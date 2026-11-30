import banchojs from 'bancho.js';
import { askYue } from '../aiService.js';
import { botConfig } from '../../config/botConfig.js';

import { handlePlayerCommands } from '../../commands/osuInGame/playerCommands.js';
import { handleInGameHelp } from '../../commands/osuInGame/helpCommand.js';
import { handleMapCommands, setRoomCurrentMap, currentRoomMapId, sendBeatmapInfoAndDL } from '../../commands/osuInGame/mapCommands.js';
import { handleRefCommands, isUserRef } from '../../commands/osuInGame/refCommands.js';
import {
    handleHostCommands,
    handlePlayerJoin,
    addPlayerToQueue,
    addPlayerToQueueSilently,
    removePlayerFromQueue,
    rotateToNextHost,
    isAutohostOn,
    enableAutohostForChannel,
    clearAfkHostTimer
} from '../../commands/osuInGame/hostCommands.js';
import { handle247RoomCommands } from '../multi247/room247Commands.js';
import { getRoomLanguage, t } from '../multi247/multilingualService.js';
import { get247RoomConfig, loadMulti247Rooms, is247CommunityRoom, unregister247Room, start247KeepAliveLoop, touch247RoomActivity, recreate247Room } from '../multi247/room247Manager.js';
import { recordRoomMatch, handleMatchEvaluationCommand, generateMatchSummaryCommentary } from './matchEvaluatorService.js';
import { recordMatchDailyPeakPP, formatDailyLeaderboardIRC } from './dailyLeaderboardService.js';
import { sendAdminDebugLog } from '../../domains/shared/logger/adminDebugLogger.js';
import { handleBanchoPM } from '../osuPmAssistant/index.js';
import { recordPlayerActivity, setPlayerLobbyPresence } from '../osuBridge/index.js';

const { BanchoClient } = banchojs;

const bancho = new BanchoClient({
    username: process.env.BANCHO_IRC_USERNAME,
    password: process.env.BANCHO_IRC_PASSWORD,
    apiKey: process.env.OSU_API_KEY
});

const RECONNECT_INITIAL_DELAY_MS = 2000;
const RECONNECT_MAX_DELAY_MS = 32000;

export const CONNECTION_STATES = {
    IDLE: 'idle',
    CONNECTING: 'connecting',
    CONNECTED: 'connected'
};

let connectionState = CONNECTION_STATES.IDLE;
let isConnected = false;
let connectPromise = null;
let isListenersAttached = false;
let reconnectAttempts = 0;
let reconnectTimer = null;
let isReconnecting = false;
const attachedChannels = new Set();
const clientStateMap = new WeakMap();

export function getBanchoConnectionState(client = bancho) {
    if (!client || client === bancho) return connectionState;
    return clientStateMap.get(client) || CONNECTION_STATES.IDLE;
}

function setClientConnectionState(client, nextState) {
    if (client && typeof client === 'object') {
        clientStateMap.set(client, nextState);
    }
    if (!client || client === bancho) {
        connectionState = nextState;
        isConnected = nextState === CONNECTION_STATES.CONNECTED;
    }
}

export function isBanchoClientConnected(client = bancho) {
    return Boolean(client && typeof client.isConnected === 'function' && client.isConnected());
}

export function isBanchoClientConnecting(client = bancho) {
    if (!client) return false;
    if (typeof client.isConnecting === 'function' && client.isConnecting()) return true;
    return client.connectState === 'CONNECTING' || client.connectState === 1;
}

export function calculateReconnectDelay(attempt, initialDelayMs = RECONNECT_INITIAL_DELAY_MS, maxDelayMs = RECONNECT_MAX_DELAY_MS) {
    const safeAttempt = Math.max(0, Number(attempt) || 0);
    return Math.min(initialDelayMs * Math.pow(2, safeAttempt), maxDelayMs);
}

function clearReconnectState() {
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    reconnectAttempts = 0;
    isReconnecting = false;
}

/**
 * Bao bọc kết nối an toàn với State Machine (idle -> connecting -> connected):
 * - Chỉ thực thi connect() khi trạng thái là 'idle'.
 * - Bọc toàn bộ trong try-catch để không bao giờ phát sinh Unhandled Promise Rejection.
 */
export async function safeConnect(client = bancho) {
    if (!client) {
        console.error('❌ [Bancho SafeConnect] Client chưa được khởi tạo.');
        return false;
    }

    try {
        // Đồng bộ trạng thái thực tế của socket nếu đã kết nối sẵn
        if (isBanchoClientConnected(client)) {
            setClientConnectionState(client, CONNECTION_STATES.CONNECTED);
            if (client === bancho) clearReconnectState();
            return true;
        }

        const currentState = getBanchoConnectionState(client);
        // Guard clause: nếu đang 'connected' hoặc 'connecting' thì chặn gọi connect() trùng lặp
        if (currentState === CONNECTION_STATES.CONNECTED || currentState === CONNECTION_STATES.CONNECTING) {
            return false;
        }

        // Chỉ thực thi kết nối khi trạng thái là 'idle'
        setClientConnectionState(client, CONNECTION_STATES.CONNECTING);

        if (isBanchoClientConnecting(client) && typeof client.disconnect === 'function') {
            try {
                await client.disconnect();
            } catch {}
            await new Promise(resolve => setTimeout(resolve, 300));
        }

        await client.connect();
        setClientConnectionState(client, CONNECTION_STATES.CONNECTED);
        if (client === bancho) clearReconnectState();
        return true;
    } catch (err) {
        const msg = String(err?.message || err || '');
        if (/already connected|already connecting/i.test(msg)) {
            if (isBanchoClientConnected(client)) {
                setClientConnectionState(client, CONNECTION_STATES.CONNECTED);
                if (client === bancho) clearReconnectState();
                return true;
            }
            if (typeof client.disconnect === 'function') {
                try {
                    await client.disconnect();
                } catch {}
            }
        }
        setClientConnectionState(client, CONNECTION_STATES.IDLE);
        console.error('❌ [Bancho SafeConnect Error]:', msg, err?.stack || '');
        return false;
    }
}

function scheduleBanchoReconnect(reason = 'Unknown') {
    const isMultiEnabled = botConfig.osuMultiplayer?.enabled;
    const isNormalEnabled = botConfig.osuMultiplayer?.normalRooms;
    const is247Enabled = botConfig.osuMultiplayer?.community247Rooms;
    const isPmAssistantEnabled = Boolean(botConfig.osuPmAssistant?.enabled);

    if (!isPmAssistantEnabled && (!isMultiEnabled || (!isNormalEnabled && !is247Enabled))) {
        return;
    }

    if (isBanchoClientConnected(bancho)) {
        setClientConnectionState(bancho, CONNECTION_STATES.CONNECTED);
        clearReconnectState();
        return;
    }

    if (connectionState === CONNECTION_STATES.CONNECTING || reconnectTimer || isReconnecting || connectPromise) {
        return;
    }

    const delay = calculateReconnectDelay(reconnectAttempts);
    const attemptNum = reconnectAttempts + 1;
    console.warn(`🔄 [Bancho IRC Reconnect] Lý do: "${reason}". Lên lịch kết nối lại lần #${attemptNum} sau ${Math.round(delay / 1000)}s...`);

    reconnectTimer = setTimeout(async () => {
        reconnectTimer = null;
        if (isBanchoClientConnected(bancho)) {
            setClientConnectionState(bancho, CONNECTION_STATES.CONNECTED);
            clearReconnectState();
            return;
        }

        isReconnecting = true;
        reconnectAttempts++;
        setClientConnectionState(bancho, CONNECTION_STATES.IDLE);

        try {
            await initBancho();
            if (isBanchoClientConnected(bancho)) {
                console.log(`✅ [Bancho IRC Reconnect] Đã khôi phục kết nối thành công ở lần thử #${attemptNum}!`);
                clearReconnectState();
                return;
            }
        } catch (recErr) {
            console.error(`❌ [Bancho IRC Reconnect] Lần thử #${attemptNum} thất bại:`, recErr?.message || recErr);
        }

        isReconnecting = false;
        scheduleBanchoReconnect('Reconnect attempt failed');
    }, delay);
}

// 🛡️ Đăng ký listener bắt lỗi toàn cục cho Bancho client ngay từ đầu
// Tránh lỗi DNS resolution (getaddrinfo EAI_AGAIN osu.ppy.sh / irc.ppy.sh) hoặc Timeout làm bùng phát Uncaught Exception
bancho.on('error', (err) => {
    const errMsg = String(err?.message || err || '');

    if (/already connected|already connecting/i.test(errMsg) && isBanchoClientConnected(bancho)) {
        setClientConnectionState(bancho, CONNECTION_STATES.CONNECTED);
        console.warn('ℹ️ [Bancho IRC] Client đã kết nối sẵn, bỏ qua lỗi trạng thái trùng.');
        return;
    }

    console.error('❌ [Bancho IRC Error]:', errMsg);
    sendAdminDebugLog('ERROR', 'Bancho IRC Error', errMsg, { stack: err?.stack });

    const isTimeoutOrNetErr = /timeout|eai_again|etimedout|econnreset|enotfound|disconnected/i.test(errMsg);
    const isSocketDisconnected = bancho && typeof bancho.isConnected === 'function' && !bancho.isConnected();

    if (isTimeoutOrNetErr || isSocketDisconnected) {
        isConnected = false;
        if (!connectPromise) {
            setClientConnectionState(bancho, CONNECTION_STATES.IDLE);
            scheduleBanchoReconnect(errMsg || 'Bancho error');
        }
    }
});

export const activeLobbies = new Map();
const channelCooldowns = new Map();
const COOLDOWN_TIME_MS = 3000;

const isRotatingMap = new Map();
const previousValidRoomMapId = new Map();
const hostViolationCount = new Map();
const isCheckingStarLimit = new Map();

export function cleanupBanchoRoomState(channelName) {
    if (!channelName) return;
    attachedChannels.delete(channelName);
    channelCooldowns.delete(channelName);
    isRotatingMap.delete(channelName);
    previousValidRoomMapId.delete(channelName);

    for (const key of hostViolationCount.keys()) {
        if (key.startsWith(`${channelName}_`)) hostViolationCount.delete(key);
    }
}

function getCurrentHostName(channel) {
    try {
        const slots = channel.lobby?.slots || [];
        const hostSlot = slots.find(s => s && s.user && s.isHost);
        if (hostSlot && hostSlot.user?.username) {
            return hostSlot.user.username;
        }
    } catch (e) { }
    return null;
}

export async function checkAndEnforceStarLimit(channel, mapId, senderUsername = 'Host') {
    if (!channel || !mapId) return false;
    const channelName = channel.name;
    const matchIdNum = channelName.replace('#mp_', '');

    const lockKey = `${channelName}_${mapId}`;
    if (isCheckingStarLimit.get(lockKey)) return false;
    isCheckingStarLimit.set(lockKey, true);
    setTimeout(() => isCheckingStarLimit.delete(lockKey), 3000);

    const is247 = is247CommunityRoom(matchIdNum);
    const roomConfig = is247 ? get247RoomConfig(matchIdNum) : null;
    const starMin = roomConfig?.starMin ?? 0.0;
    const starMax = roomConfig?.starMax ?? 6.99;

    const mapData = await fetchBeatmapData(mapId);
    const starRating = mapData ? parseFloat(mapData.difficultyrating) : null;

    if (starRating !== null) {
        if (starRating < starMin || starRating > starMax) {
            console.warn(`[Star Guard] ⚠️ Map ID ${mapId} (${starRating.toFixed(2)}★) ngoài giới hạn ${starMin.toFixed(1)}★ - ${starMax.toFixed(2)}★ trong ${channelName}!`);

            const currentHost = getCurrentHostName(channel) || senderUsername;
            const countKey = `${channelName}_${currentHost.toLowerCase()}`;
            const violations = (hostViolationCount.get(countKey) || 0) + 1;
            hostViolationCount.set(countKey, violations);

            let prevMap = previousValidRoomMapId.get(channelName);
            if (!prevMap || prevMap === mapId) {
                const activeCurrent = currentRoomMapId.get(channelName);
                if (activeCurrent && activeCurrent !== mapId) {
                    prevMap = activeCurrent;
                }
            }

            if (violations >= 5) {
                await channel.sendMessage(`YUE: [Star Limit Penalty] Host ${currentHost} exceeded maximum violations (5/5) for picking ${starRating.toFixed(2)}★ outside ${starMin.toFixed(1)}★ - ${starMax.toFixed(2)}★! Force rotating host!`);
                hostViolationCount.set(countKey, 0);
                if (prevMap && prevMap !== mapId) {
                    await channel.sendMessage(`!mp map ${prevMap}`);
                }
                await rotateToNextHost(channel);
            } else {
                await channel.sendMessage(`YUE: [Star Limit Violation] Beatmap rating (${starRating.toFixed(2)}★) exceeds room limit (${starMin.toFixed(1)}★ - ${starMax.toFixed(2)}★)! Warning (${violations}/5)! Reverting map...`);
                if (prevMap && prevMap !== mapId) {
                    await channel.sendMessage(`!mp map ${prevMap}`);
                    console.log(`[Star Guard] 🔄 Đã ép đổi phòng ${channelName} về map hợp lệ trước đó: ${prevMap}`);
                } else {
                    console.warn(`[Star Guard] ⚠️ Không tìm thấy map hợp lệ trước đó để revert cho ${channelName}.`);
                }
            }
            return true;
        }
    }

    previousValidRoomMapId.set(channelName, mapId);
    return false;
}

function isCurrentHost(channel, username) {
    try {
        const slots = channel.lobby?.slots || [];
        const hostSlot = slots.find(s => s && s.user && s.isHost);
        if (hostSlot && hostSlot.user?.username) {
            return hostSlot.user.username.toLowerCase() === username.toLowerCase();
        }
        const firstPlayer = slots.find(s => s && s.user);
        if (firstPlayer && firstPlayer.user?.username) {
            return firstPlayer.user.username.toLowerCase() === username.toLowerCase();
        }
    } catch (err) {
        console.error('[HostCheck Error]:', err.message);
    }
    return false;
}

const lastAutoStartMap = new Map();

async function triggerAutoStart(channel) {
    try {
        const channelName = channel.name;
        const now = Date.now();
        const lastStart = lastAutoStartMap.get(channelName) || 0;
        if (now - lastStart < 10000) return; // Cooldown 10 giây để chống spam start

        lastAutoStartMap.set(channelName, now);
        console.log(`[AutoStart Tracker] 🚀 Phát hiện tất cả người chơi trong ${channelName} đã Ready!`);
        await channel.sendMessage("YUE: All players are ready! Starting match in 10s...");
        await channel.sendMessage("!mp start 10");
    } catch (err) {
        console.error('[AutoStart Error]:', err.message);
    }
}

export function attachLobbyEvents(channel) {
    const lobby = channel?.lobby;
    if (!lobby || attachedChannels.has(channel.name)) return;
    attachedChannels.add(channel.name);

    const matchId = channel.name.replace('#mp_', '');

    lobby.on("beatmap", async (beatmap) => {
        try {
            touch247RoomActivity(matchId);
            clearAfkHostTimer(channel.name);
            if (beatmap && beatmap.id) {
                const mapId = String(beatmap.id);
                const isViolation = await checkAndEnforceStarLimit(channel, mapId);
                if (!isViolation) {
                    setRoomCurrentMap(channel.name, mapId);
                    console.log(`[Lobby Event] 🗺️ Đã cập nhật Beatmap ID: ${mapId}`);
                }
            }
        } catch (e) {
            console.error('[Lobby Beatmap Event Error]:', e.message);
        }
    });

    lobby.on("allPlayersReady", async () => {
        touch247RoomActivity(matchId);
        clearAfkHostTimer(channel.name);
        await triggerAutoStart(channel);
    });

    lobby.on("playerJoined", (obj) => {
        try {
            touch247RoomActivity(matchId);
            const userObj = obj.player?.user || obj.user;
            const username = userObj?.username;
            if (username) {
                addPlayerToQueue(channel, username);
                try {
                    const roomCfg = get247RoomConfig(matchId);
                    setPlayerLobbyPresence({
                        userId: userObj?.id || null,
                        username,
                        matchId,
                        roomName: roomCfg?.roomName || '',
                        joined: true
                    });
                } catch {}
            }
        } catch (e) {
            console.error('[PlayerJoined Event Error]:', e.message);
        }
    });

    lobby.on("playerLeft", (obj) => {
        try {
            touch247RoomActivity(matchId);
            const userObj = obj.player?.user || obj.user;
            const username = userObj?.username;
            if (username) {
                removePlayerFromQueue(channel, username);
                try {
                    const roomCfg = get247RoomConfig(matchId);
                    setPlayerLobbyPresence({
                        userId: userObj?.id || null,
                        username,
                        matchId,
                        roomName: roomCfg?.roomName || '',
                        joined: false
                    });
                } catch {}
            }
        } catch (e) {
            console.error('[PlayerLeft Event Error]:', e.message);
        }
    });
}

export async function forceJoinLobby(matchId, retries = 3) {
    const channelName = `#mp_${matchId}`;
    for (let attempt = 1; attempt <= retries; attempt++) {
        try {
            await initBancho();
            const channel = bancho.getChannel(channelName);

            await channel.join();
            attachLobbyEvents(channel);
            enableAutohostForChannel(channel);

            const existingData = activeLobbies.get(matchId) || {};
            activeLobbies.set(matchId, {
                ...existingData,
                matchId: String(matchId),
                channel: channel,
                lobby: channel.lobby
            });

            console.log(`✅ Đã ép Yue rejoin thành công vào ${channelName}`);

            // 🎯 Đồng bộ ngay trạng thái phòng via !mp settings khi vừa Rejoin/Kết nối
            try {
                const { sync247RoomStateViaMpSettings } = await import('../multi247/room247Manager.js');
                await sync247RoomStateViaMpSettings(channel);
            } catch (syncErr) {
                console.warn(`[forceJoinLobby] Lỗi sync !mp settings cho ${channelName}:`, syncErr.message);
            }

            return true;
        } catch (err) {
            console.error(`⚠️ Lỗi khi force join ${channelName} (thử lần ${attempt}/${retries}):`, err.message || err);
            if (attempt >= retries) {
                sendAdminDebugLog('ERROR', `Không thể rejoin phòng ${channelName}`, err.message || String(err), { matchId, stack: err?.stack });
            }
            if (attempt < retries) {
                await new Promise(resolve => setTimeout(resolve, 2000));
            } else {
                activeLobbies.delete(matchId);
                const isNoSuchChannel = (err.message || '').toLowerCase().includes('no such channel');
                if (isNoSuchChannel) {
                    if (is247CommunityRoom(matchId)) {
                        console.log(`🔄 [Bancho IRC] Phòng 24/7 ${matchId} đã bị Bancho tự đóng. Tiến hành tự động tái tạo phòng 24/7 mới...`);
                        recreate247Room(matchId, bancho).catch(e => { console.error('[recreate247Room Async Error]:', e.message); sendAdminDebugLog('ERROR', `Tái tạo phòng 24/7 thất bại (${matchId})`, e.message, { matchId, stack: e.stack }); });
                    } else {
                        unregister247Room(matchId);
                        console.log(`ℹ️ [Bancho IRC] Đã tự động dọn dẹp phòng ${matchId} khỏi DB vì phòng đã thực sự bị xóa trên Bancho.`);
                    }
                } else {
                    console.log(`⚠️ [Bancho IRC] Giữ lại phòng 24/7 ${matchId} trong DB để tiếp tục tự động rejoin ở chu kỳ sau.`);
                }
                return false;
            }
        }
    }
    return false;
}

export async function initBancho() {
    const isMultiEnabled = botConfig.osuMultiplayer?.enabled;
    const isNormalEnabled = botConfig.osuMultiplayer?.normalRooms;
    const is247Enabled = botConfig.osuMultiplayer?.community247Rooms;
    const isPmAssistantEnabled = Boolean(botConfig.osuPmAssistant?.enabled);

    if (!isPmAssistantEnabled && (!isMultiEnabled || (!isNormalEnabled && !is247Enabled))) {
        console.log('⚡ [Master Control Panel] Tính năng Osu Multiplayer & PM Assistant đang TẮT!');
        return null;
    }

    if (connectionState === CONNECTION_STATES.CONNECTED && isBanchoClientConnected(bancho)) {
        return bancho;
    }

    if (connectionState === CONNECTION_STATES.CONNECTING && connectPromise) {
        return connectPromise;
    }

    if (isBanchoClientConnected(bancho)) {
        setClientConnectionState(bancho, CONNECTION_STATES.CONNECTED);
        return bancho;
    }

    if (connectPromise) return connectPromise;

    if (connectionState !== CONNECTION_STATES.IDLE) {
        setClientConnectionState(bancho, CONNECTION_STATES.IDLE);
    }

    let justConnected = false;
    connectPromise = (async () => {
        try {
            const ok = await safeConnect(bancho);
            if (!ok) {
                throw new Error('safeConnect failed without exception');
            }
            justConnected = true;
            console.log('✅ Đã kết nối thành công tới osu! Bancho IRC!');

            if (!isListenersAttached) {
                isListenersAttached = true;
                bancho.removeAllListeners('PM');
                bancho.removeAllListeners('CM');
                bancho.removeAllListeners('disconnected');

                bancho.on('PM', handleBanchoPM);
                bancho.on('CM', handleInGameChat);
                bancho.on('disconnected', (err) => {
                    const reason = err?.message || 'Disconnected';
                    console.warn('⚠️ [Bancho IRC] Đã ngắt kết nối khỏi Bancho IRC:', reason);
                    sendAdminDebugLog('WARN', 'Bancho IRC bị ngắt kết nối', reason);
                    setClientConnectionState(bancho, CONNECTION_STATES.IDLE);
                    connectPromise = null;
                    scheduleBanchoReconnect(reason);
                });
            }

            return bancho;
        } catch (err) {
            setClientConnectionState(bancho, CONNECTION_STATES.IDLE);
            const errMsg = err?.message || String(err || 'Connect failed');
            console.error('❌ Lỗi kết nối Bancho IRC:', errMsg);
            sendAdminDebugLog('ERROR', 'Không thể kết nối Bancho IRC', errMsg, { stack: err?.stack });
            if (!isReconnecting) {
                scheduleBanchoReconnect(errMsg);
            }
            return bancho;
        } finally {
            connectPromise = null;
            if (!isBanchoClientConnected(bancho) && connectionState !== CONNECTION_STATES.IDLE) {
                setClientConnectionState(bancho, CONNECTION_STATES.IDLE);
            }
        }
    })();

    const client = await connectPromise;

    // Khôi phục phòng 24/7 bên ngoài connectPromise để forceJoinLobby không bao giờ tạo vòng chờ Promise
    if (justConnected && is247Enabled && isBanchoClientConnected(bancho)) {
        console.log('🌐 [Bancho IRC] Đang khôi phục các phòng 24/7 Cộng Đồng...');
        const stored247Rooms = loadMulti247Rooms();
        for (const matchId of Object.keys(stored247Rooms)) {
            if (!activeLobbies.has(matchId)) {
                activeLobbies.set(matchId, {
                    matchId: String(matchId),
                    ownerId: stored247Rooms[matchId].ownerDiscordId,
                    createdAt: stored247Rooms[matchId].createdAt || Date.now()
                });
            }
        }

        for (const [matchId] of activeLobbies.entries()) {
            await forceJoinLobby(matchId);
        }

        // 💓 Bật Vòng lặp Keep-Alive giữ phòng 24/7 không bị Bancho tự đóng
        if (botConfig.osuMultiplayer?.keepAliveHeartbeat) {
            start247KeepAliveLoop(bancho);
        }
    } else if (justConnected && !is247Enabled) {
        console.log('ℹ️ [Bancho IRC] Tính năng Phòng 24/7 đang TẮT trên instance này.');
    }

    return client;
}

export async function fetchBeatmapData(beatmapId) {
    if (!beatmapId) return null;
    try {
        const apiKey = process.env.OSU_API_KEY;
        if (!apiKey) return null;

        const res = await fetch(`https://osu.ppy.sh/api/get_beatmaps?k=${apiKey}&b=${beatmapId}`);
        const data = await res.json();

        if (data && data.length > 0) {
            return data[0];
        }
    } catch (e) {
        console.error('Lỗi fetch beatmap data:', e.message);
    }
    return null;
}

async function fetchBeatmapDetail(beatmapId) {
    const bm = await fetchBeatmapData(beatmapId);
    if (bm) {
        return `${bm.artist} - ${bm.title} [${bm.version}] (${parseFloat(bm.difficultyrating).toFixed(2)}★)`;
    }
    return null;
}

/**
 * 🎯 HÀM ĐỊNH TUYẾN THỰC THI LỆNH
 */
export async function executeRoutedCommand(channel, messageObj, commandString, senderUsername) {
    try {
        const trimmedCmd = commandString.trim();
        const args = trimmedCmd.split(/ +/);
        const command = args[0].toLowerCase();
        const commandArgs = args.slice(1);

        if (command.startsWith('!mp')) {
            if (!isUserRef(channel.name, senderUsername)) {
                console.log(`[Security Check] ⛔ ${senderUsername} tried running ${trimmedCmd} but is not Ref/Admin.`);
                return await channel.sendMessage(`YUE: Only Ref/Admin has permission to execute Bancho commands directly (${command})!`);
            }

            let finalCmd = trimmedCmd;
            // Tự động kiểm tra và khớp tên người chơi nguyên bản trong game cho lệnh !mp host <user>
            if (command === '!mp' && commandArgs[0]?.toLowerCase() === 'host' && commandArgs[1]) {
                const targetSearch = commandArgs.slice(1).join(' ').trim().toLowerCase();
                const slots = channel.lobby?.slots || [];
                const activePlayers = slots.filter(s => s && s.user).map(s => s.user.username);

                const matchedUser = activePlayers.find(p => {
                    const pLower = p.toLowerCase();
                    const pClean = pLower.replace(/\[|\]/g, '');
                    const targetClean = targetSearch.replace(/\[|\]/g, '');
                    return pLower === targetSearch || pClean === targetClean || pLower.includes(targetSearch);
                });

                if (matchedUser) {
                    finalCmd = `!mp host ${matchedUser}`;
                }
            }

            return await channel.sendMessage(finalCmd);
        }
        if (['.help', '!help', '.info', '!info'].includes(command)) {
            return await handleInGameHelp(channel);
        }
        if (['.sr', '!sr', '.stars', '!stars', '.vote', '!vote', '.roominfo', '!roominfo', '.247', '!247'].includes(command)) {
            return await handle247RoomCommands(channel, messageObj, commandString, senderUsername);
        }
        if (['.addref', '!addref', '.rmref', '!rmref', '.refs', '!refs'].includes(command)) {
            return await handleRefCommands(channel, messageObj, commandArgs, command);
        }
        if (['.map', '!map', '.m', '.abort', '!abort', '.time', '!time', '.timer', '.rnd', '!rnd', '.random', '!random', '.dl', '!dl', '.dlmap', '!dlmap', '.link', '!link', '.a', '!a', '.accept', '!accept'].includes(command)) {
            return await handleMapCommands(channel, messageObj, commandArgs, command);
        }
        if (['.rs', '!rs', '.r', '!r', '.rc', '!rc', '.rm', '!rm', '.rt', '!rt', '.me', '!me', '.mypp', '!mypp', '.tm', '!tm', '.topmulti', '!topmulti'].includes(command)) {
            return await handlePlayerCommands(channel, messageObj, commandArgs, command);
        }
        if ([
            '.ah', '!ah', '.autohost', '!autohost',
            '.ahoff', '!ahoff', '.unah', '!unah', '.autohostoff',
            '.next', '!next', '.skip', '!skip',
            '.q', '!q', '.queue', '!queue',
            '.host', '!host'
        ].includes(command)) {
            return await handleHostCommands(channel, messageObj, commandArgs, command);
        }
    } catch (err) {
        console.error(`❌ Lỗi thực thi lệnh ${commandString}:`, err.message);
    }
}

async function handleInGameChat(message) {
    try {
        const channel = message.channel;
        const channelName = channel?.name || '';
        const content = message.message?.trim() || '';
        const senderUsername = message.user?.ircUsername || message.user?.username || 'Player';

        if (!channelName.startsWith('#mp_')) return;
        if (content.startsWith('YUE:')) return;

        const matchId = channelName.replace('#mp_', '');
        touch247RoomActivity(matchId);

        // Tự động ghi nhận người chơi thực tế vào hàng đợi Autohost khi họ trò chuyện
        const botIrcUser = (process.env.BANCHO_IRC_USERNAME || '').toLowerCase().replace(/^\[|\]$/g, '');
        const senderLower = senderUsername.toLowerCase().replace(/^\[|\]$/g, '');
        const isBotUser = senderLower === 'banchobot' || (botIrcUser && senderLower === botIrcUser);

        if (!isBotUser) {
            if (is247CommunityRoom(matchId) && !isAutohostOn(channelName)) {
                enableAutohostForChannel(channel);
            }
            if (isAutohostOn(channelName)) {
                addPlayerToQueueSilently(channelName, senderUsername);
            }

            // 💬 Đồng bộ chat từ Bancho IRC sang Discord
            try {
                const { forwardBanchoChatToDiscord } = await import('../multiChatSyncService.js');
                await forwardBanchoChatToDiscord(channelName, senderUsername, content);
            } catch (syncErr) {
                console.error('❌ Lỗi gọi forwardBanchoChatToDiscord:', syncErr.message);
            }
        }

        // 🎯 XỬ LÝ SỰ KIỆN TỪ BANCHOBOT
        if (senderUsername.toLowerCase() === 'banchobot') {
            const lowerContent = content.toLowerCase();

            // Bắt sự kiện phòng bị giải tán / đóng từ BanchoBot
            if (lowerContent.includes('closed the match') || lowerContent.includes('closed match') || lowerContent.includes('match disbanded') || lowerContent.includes('disbanded the match')) {
                const matchId = channelName.replace('#mp_', '');
                if (is247CommunityRoom(matchId)) {
                    console.log(`🔄 [BanchoBot Tracker] Phòng 24/7 ${matchId} đã bị giải tán/đóng trên Bancho. Tiến hành tự động tái tạo phòng mới...`);
                    recreate247Room(matchId, bancho).catch(e => console.error('[recreate247Room BanchoClose Error]:', e.message));
                }
                return;
            }

            // Bắt sự kiện tất cả người chơi đã Ready từ BanchoBot chat
            if (lowerContent.includes('all players are ready') || lowerContent.includes('all players ready')) {
                clearAfkHostTimer(channelName);
                await triggerAutoStart(channel);
                return;
            }

            // Tối ưu bắt ID Beatmap từ tin nhắn BanchoBot & Kiểm tra Star Limit
            if (lowerContent.includes('changed beatmap to') || lowerContent.includes('beatmap changed to') || lowerContent.includes('selected:')) {
                clearAfkHostTimer(channelName);
                const match = content.match(/\/(?:b|beatmaps)\/(\d+)/i) || content.match(/b\/(\d+)/i);
                if (match && match[1]) {
                    const mapId = match[1];
                    const isViolation = await checkAndEnforceStarLimit(channel, mapId, senderUsername);
                    if (!isViolation) {
                        setRoomCurrentMap(channelName, mapId);
                        const mapData = await fetchBeatmapData(mapId);
                        const starRating = mapData ? parseFloat(mapData.difficultyrating) : null;
                        console.log(`[BanchoBot Tracker] 🗺️ Đã lưu Beatmap ID: ${mapId} (${starRating ? starRating.toFixed(2) + '★' : 'N/A'})`);
                        await sendBeatmapInfoAndDL(channel, mapId);
                    }
                }
                return;
            }

            if (lowerContent.includes('joined in slot')) {
                const joinedUser = content.split(' joined in slot')[0].trim();
                if (joinedUser) {
                    await handlePlayerJoin(channel, joinedUser);
                    try {
                        const roomCfg = get247RoomConfig(matchId);
                        setPlayerLobbyPresence({ username: joinedUser, matchId, roomName: roomCfg?.roomName || '', joined: true });
                    } catch {}
                }
                return;
            }

            if (lowerContent.includes('left the game')) {
                const leftUser = content.split(' left the game')[0].trim();
                if (leftUser) {
                    await removePlayerFromQueue(channel, leftUser);
                    try {
                        const roomCfg = get247RoomConfig(matchId);
                        setPlayerLobbyPresence({ username: leftUser, matchId, roomName: roomCfg?.roomName || '', joined: false });
                    } catch {}
                }
                return;
            }

            if (lowerContent.includes('the match has finished')) {
                const matchId = channelName.replace('#mp_', '');
                clearAfkHostTimer(channelName);

                // 🎯 TỰ ĐỘNG GHI NHỚ TRẬN ĐẤU VỪA HOÀN THÀNH VÀO BỘ NHỚ RAM & BÌNH LUẬN TRẬN ĐẤU & BẢNG XẾP HẠNG NGÀY
                setTimeout(async () => {
                    try {
                        let matchSummary = await recordRoomMatch(matchId, channelName);
                        // Retry nếu osu! API chưa kịp cập nhật điểm trận đấu vừa xong
                        if (!matchSummary || !matchSummary.scores || matchSummary.scores.length === 0) {
                            console.log(`[Bancho Match] ⏳ Match ID ${matchId} chưa có điểm số ngay, chờ 1.5s để thử lại...`);
                            await new Promise(r => setTimeout(r, 1500));
                            matchSummary = await recordRoomMatch(matchId, channelName);
                        }

                        if (matchSummary && matchSummary.scores && matchSummary.scores.length > 0) {
                            // ⚡ Chạy SONG SONG việc tạo câu bình luận AI và việc tính/kiểm tra .rs Peak PP để không chặn nhau
                            const commentaryPromise = (botConfig.osuMultiplayer?.aiMatchCommentary !== false)
                                ? generateMatchSummaryCommentary(matchSummary).catch(() => null)
                                : Promise.resolve(null);

                            // 🏆 Ghi nhận Peak PP Ngày cho từng người chơi
                            await recordMatchDailyPeakPP(matchSummary);

                            // 🔗 Đồng bộ kết quả trận đấu vào Nhật ký In-Game cho Yue Discord
                            try {
                                const bmTitle = matchSummary.beatmap?.title || 'Beatmap';
                                const bmVer = matchSummary.beatmap?.version ? `[${matchSummary.beatmap.version}]` : '';
                                for (const sc of matchSummary.scores) {
                                    const modsPart = sc.mod && sc.mod !== 'NM' ? ` +${sc.mod}` : '';
                                    const ppPart = sc.pp ? ` ~${Math.round(sc.pp)}pp` : '';
                                    const statusPart = sc.passed === false ? 'FAIL' : `#${sc.roomRank || '?'}/${sc.roomTotal || '?'}`;
                                    recordPlayerActivity({
                                        userId: sc.userId || null,
                                        username: sc.username || '',
                                        type: 'multi_match',
                                        summary: `Đánh Multi bài ${bmTitle} ${bmVer}${modsPart} (${statusPart}, ${sc.accuracy}% acc, ${sc.maxcombo}x, ${sc.misses} miss${ppPart})`
                                    });
                                }
                            } catch {}

                            // 📊 Ưu tiên gửi Bảng Xếp Hạng Top 5 Peak PP Ngày NGAY LẬP TỨC sau khi tính xong
                            if (botConfig.osuMultiplayer?.dailyLeaderboard !== false) {
                                const lbMsg = formatDailyLeaderboardIRC(5);
                                if (lbMsg) {
                                    await channel.sendMessage(lbMsg);
                                }
                            }

                            // 💬 Gửi bình luận MVP/Choke (đã chạy song song và có timeout 3.5s)
                            const commentary = await commentaryPromise;
                            if (commentary) {
                                await new Promise(r => setTimeout(r, 400));
                                await channel.sendMessage(commentary);
                            }
                        } else {
                            console.warn(`[Bancho Match] ⚠️ Không lấy được điểm số của Match ID ${matchId} sau khi thử lại.`);
                            sendAdminDebugLog('WARN', 'Không lấy được điểm số trận đấu', `Match ${matchId} không có dữ liệu điểm sau khi retry (kiểm tra log "Lỗi ghi nhận trận đấu").`, { matchId });
                        }
                    } catch (mErr) {
                        console.error('[MatchEvaluator AutoRecord Error]:', mErr.message);
                        sendAdminDebugLog('ERROR', 'Lỗi ghi nhận điểm / bảng xếp hạng sau trận', mErr.message, { matchId, stack: mErr.stack });
                    }
                }, 1200);

                if (is247CommunityRoom(matchId) && !isAutohostOn(channelName)) {
                    enableAutohostForChannel(channel);
                }

                if (isAutohostOn(channelName)) {
                    if (isRotatingMap.get(channelName)) return;
                    isRotatingMap.set(channelName, true);

                    setTimeout(async () => {
                        try {
                            await rotateToNextHost(channel);
                        } catch (rotErr) {
                            console.error('[Autohost Rotate Error]:', rotErr.message);
                            sendAdminDebugLog('ERROR', 'Lỗi xoay host Autohost', rotErr.message, { matchId, stack: rotErr.stack });
                        } finally {
                            isRotatingMap.set(channelName, false);
                        }
                    }, 1000);
                }
                return;
            }

            return;
        }

        if (content.toLowerCase() === '.yue help' || content.startsWith('.help') || content.startsWith('!help') || content.startsWith('.info') || content.startsWith('!info')) {
            const now = Date.now();
            const lastHelpUsed = channelCooldowns.get(`${channelName}_help`) || 0;
            if (now - lastHelpUsed < 5000) return;
            channelCooldowns.set(`${channelName}_help`, now);

            return await handleInGameHelp(channel);
        }

        const firstWord = content.split(/ +/)[0].toLowerCase();

        // 🎯 Lệnh đánh giá trận đấu trực tiếp
        if (['.match', '!match', '.danhgia', '!danhgia', '.review', '!review'].includes(firstWord)) {
            const now = Date.now();
            const lastUsed = channelCooldowns.get(channelName) || 0;
            if (now - lastUsed < COOLDOWN_TIME_MS) return;
            channelCooldowns.set(channelName, now);

            return await handleMatchEvaluationCommand(channel, senderUsername, content);
        }

        const standardCommands = [
            '.sr', '!sr', '.stars', '!stars', '.vote', '!vote', '.roominfo', '!roominfo', '.247', '!247',
            '.host', '!host',
            '.addref', '!addref', '.rmref', '!rmref', '.refs', '!refs',
            '.abort', '!abort', '.time', '!time', '.timer', '.rnd', '!rnd', '.random', '!random',
            '.map', '!map', '.m', '.dl', '!dl', '.dlmap', '!dlmap', '.link', '!link', '.a', '!a', '.accept', '!accept',
            '.rs', '!rs', '.r', '!r', '.rc', '!rc', '.rm', '!rm', '.rt', '!rt',
            '.me', '!me', '.mypp', '!mypp', '.tm', '!tm', '.topmulti', '!topmulti',
            '.ah', '!ah', '.autohost', '!autohost', '.ahoff', '!ahoff', '.unah', '!unah',
            '.next', '!next', '.skip', '!skip', '.q', '!q', '.queue', '!queue'
        ];

        if (standardCommands.includes(firstWord)) {
            return await executeRoutedCommand(channel, message, content, senderUsername);
        }

        if (firstWord === '.yue' || firstWord === '!yue') {
            const now = Date.now();
            const lastUsed = channelCooldowns.get(channelName) || 0;
            if (now - lastUsed < COOLDOWN_TIME_MS) return;
            channelCooldowns.set(channelName, now);

            return await handle247RoomCommands(channel, message, content, senderUsername);
        }

    } catch (globalErr) {
        console.error('💥 Lỗi toàn cục handleInGameChat:', globalErr.message);
        sendAdminDebugLog('ERROR', 'Lỗi toàn cục handleInGameChat', globalErr.message, { stack: globalErr.stack });
    }
}

export function getBanchoClient() {
    return bancho;
}