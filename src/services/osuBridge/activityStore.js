import fs from 'fs';
import path from 'path';
import { safeReadJSON, safeWriteJSON } from '../../domains/shared/storage/safeStorage.js';

export const ACTIVITY_FILE = path.resolve('data/playerActivity.json');

const MAX_EVENTS_PER_PLAYER = 8;
const EVENT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PLAYERS_STORED = 200;

function cleanLowerName(username) {
    return String(username || '').trim().replace(/^\[|\]$/g, '').toLowerCase();
}

function getStorageKey(userId, username) {
    if (userId !== undefined && userId !== null && /^\d+$/.test(String(userId).trim())) {
        return `uid_${Number(userId)}`;
    }
    const lower = cleanLowerName(username);
    return lower ? `name_${lower}` : null;
}

function loadAllActivities() {
    const dir = path.dirname(ACTIVITY_FILE);
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
    const raw = safeReadJSON(ACTIVITY_FILE, { players: {} });
    return {
        players: (raw && typeof raw.players === 'object' && raw.players) ? raw.players : {}
    };
}

function saveAllActivities(store) {
    // Giới hạn số player lưu tối đa để file luôn nhẹ
    const entries = Object.entries(store.players || {});
    if (entries.length > MAX_PLAYERS_STORED) {
        entries.sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0));
        store.players = Object.fromEntries(entries.slice(0, MAX_PLAYERS_STORED));
    }
    return safeWriteJSON(ACTIVITY_FILE, store);
}

function pruneOldEvents(events, now = Date.now()) {
    if (!Array.isArray(events)) return [];
    return events.filter(ev => ev && ev.summary && (now - (ev.timestamp || 0) <= EVENT_TTL_MS));
}

function ensurePlayerEntry(store, userId, username) {
    const uidKey = getStorageKey(userId, null);
    const nameKey = getStorageKey(null, username);
    const primaryKey = uidKey || nameKey;
    if (!primaryKey) return null;

    // Nếu có UID và trước đó từng lưu dưới nameKey -> gộp sang uidKey
    if (uidKey && nameKey && store.players[nameKey] && !store.players[uidKey]) {
        store.players[uidKey] = store.players[nameKey];
        delete store.players[nameKey];
    } else if (uidKey && nameKey && store.players[nameKey] && store.players[uidKey]) {
        const mergedEvents = [
            ...(store.players[uidKey].events || []),
            ...(store.players[nameKey].events || [])
        ].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0)).slice(-MAX_EVENTS_PER_PLAYER);
        store.players[uidKey].events = mergedEvents;
        if (!store.players[uidKey].inLobby && store.players[nameKey].inLobby) {
            store.players[uidKey].inLobby = store.players[nameKey].inLobby;
        }
        delete store.players[nameKey];
    }

    if (!store.players[primaryKey]) {
        store.players[primaryKey] = {
            userId: userId ? Number(userId) : null,
            username: String(username || '').trim(),
            inLobby: null,
            events: [],
            updatedAt: Date.now()
        };
    }

    const entry = store.players[primaryKey];
    if (userId) entry.userId = Number(userId);
    if (username) entry.username = String(username).trim();
    entry.events = pruneOldEvents(entry.events);
    return entry;
}

/**
 * Ghi nhận 1 sự kiện hoạt động in-game mới nhất của người chơi (tối đa 8 sự kiện trong 24h)
 */
export function recordPlayerActivity({ userId = null, username = '', type = 'event', summary = '' } = {}) {
    const cleanSummary = String(summary || '').replace(/\s+/g, ' ').trim().slice(0, 260);
    if (!cleanSummary) return null;

    const store = loadAllActivities();
    const entry = ensurePlayerEntry(store, userId, username);
    if (!entry) return null;

    const now = Date.now();
    entry.events.push({
        type: String(type || 'event'),
        summary: cleanSummary,
        timestamp: now
    });
    if (entry.events.length > MAX_EVENTS_PER_PLAYER) {
        entry.events = entry.events.slice(-MAX_EVENTS_PER_PLAYER);
    }
    entry.updatedAt = now;

    saveAllActivities(store);
    return entry;
}

/**
 * Cập nhật trạng thái đang ở trong phòng Multi (#mp_...) của người chơi
 */
export function setPlayerLobbyPresence({ userId = null, username = '', matchId = null, roomName = '', joined = true } = {}) {
    const store = loadAllActivities();
    const entry = ensurePlayerEntry(store, userId, username);
    if (!entry) return null;

    const now = Date.now();
    const roomLabel = roomName ? `${roomName} (#${matchId})` : `phòng #${matchId || '?'}`;

    if (joined) {
        entry.inLobby = {
            matchId: matchId ? String(matchId) : null,
            roomName: roomName || '',
            updatedAt: now
        };
        entry.events.push({
            type: 'lobby_join',
            summary: `Vào ${roomLabel}`,
            timestamp: now
        });
    } else {
        entry.inLobby = null;
        entry.events.push({
            type: 'lobby_leave',
            summary: `Rời ${roomLabel}`,
            timestamp: now
        });
    }

    if (entry.events.length > MAX_EVENTS_PER_PLAYER) {
        entry.events = entry.events.slice(-MAX_EVENTS_PER_PLAYER);
    }
    entry.updatedAt = now;

    saveAllActivities(store);
    return entry;
}

/**
 * Đọc lại nhật ký hoạt động in-game gần đây (tự động dọn các sự kiện cũ hơn 24h)
 */
export function getPlayerActivity({ userId = null, username = '' } = {}) {
    const store = loadAllActivities();
    const uidKey = getStorageKey(userId, null);
    const nameKey = getStorageKey(null, username);
    const now = Date.now();

    const uidEntry = uidKey ? store.players[uidKey] : null;
    const nameEntry = nameKey ? store.players[nameKey] : null;

    if (!uidEntry && !nameEntry) return null;

    const events = pruneOldEvents([
        ...(nameEntry?.events || []),
        ...(uidEntry?.events || [])
    ], now).sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0)).slice(-MAX_EVENTS_PER_PLAYER);

    let inLobby = uidEntry?.inLobby || nameEntry?.inLobby || null;
    if (inLobby && (now - (inLobby.updatedAt || 0) > EVENT_TTL_MS)) {
        inLobby = null;
    }

    return {
        userId: uidEntry?.userId || nameEntry?.userId || (userId ? Number(userId) : null),
        username: uidEntry?.username || nameEntry?.username || username,
        inLobby,
        events,
        updatedAt: Math.max(uidEntry?.updatedAt || 0, nameEntry?.updatedAt || 0)
    };
}

/**
 * Kiểm tra xem câu chat Discord có đang nhắc tới ván vừa chơi / điểm số osu! hay không
 */
export function shouldLazyFetchRecentPlay(userText = '') {
    const clean = String(userText || '')
        .toLowerCase()
        .replace(/đ/g, 'd')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '');

    if (!clean) return false;
    return /\b(choke|miss|misses|fc|pp|map|beatmap|recent|score|acc|combo|multi|osu|pass|play)\b/.test(clean)
        || /(bai nay|van nay|tran nay|vua choi|vua danh|moi choi|moi danh|tach roi|gay roi|cay qua)/.test(clean);
}
