import { botConfig } from '../../domains/shared/config/botConfig.js';
import { getLinkedOsuAccount, findUserByAnyNameOrId } from '../osu/userService.js';
import { getUserRecentPlay } from '../osu/osuService.js';
import { getPlayerStandingsSummary } from '../osu/dailyLeaderboardService.js';
import { memoryProvider } from '../../brain/MemoryProvider.js';
import { selectRelevantMemories } from '../../brain/memoryManagerService.js';
import { loadDmUserMemory, getDmMemoriesForContext } from '../discordDm/dmMemoryStore.js';
import { getPlayerActivity, shouldLazyFetchRecentPlay } from './activityStore.js';

const recentPlayCache = new Map();

function formatMinutesAgo(tsOrIso) {
    if (!tsOrIso) return '';
    const ts = typeof tsOrIso === 'number' ? tsOrIso : Date.parse(tsOrIso);
    if (isNaN(ts)) return '';
    const mins = Math.max(0, Math.round((Date.now() - ts) / 60000));
    if (mins < 1) return 'vừa xong';
    if (mins < 60) return `${mins} phút trước`;
    const hours = Math.round(mins / 60);
    return `${hours} giờ trước`;
}

function formatRecentPlayOneLiner(data) {
    if (!data || !data.score) return '';
    const s = data.score;
    const bm = s.beatmap || {};
    const bms = s.beatmapset || {};
    const title = bms.title || 'Unknown Map';
    const diff = bm.version ? `[${bm.version}]` : '';
    const modsArr = Array.isArray(s.mods)
        ? s.mods.map(m => (typeof m === 'string' ? m : m.acronym)).filter(Boolean)
        : [];
    const modsStr = modsArr.length > 0 ? ` +${modsArr.join('')}` : '';
    const acc = s.accuracy !== undefined ? `${(s.accuracy <= 1 ? s.accuracy * 100 : s.accuracy).toFixed(2)}%` : '?%';
    const stats = s.statistics || {};
    const misses = stats.count_miss ?? stats.miss ?? 0;
    const ppStr = s.pp ? `${Math.round(s.pp)}pp` : 'Unranked';
    const ago = formatMinutesAgo(s.created_at);
    const passStatus = s.passed === false ? 'FAIL' : `Rank ${s.rank || '?'}`;

    return `${title} ${diff}${modsStr} | ${passStatus} | ${acc} | ${s.max_combo || 0}x | ${misses} miss | ${ppStr}${ago ? ` (${ago})` : ''}`;
}

function inferModeFromPrompt(userPrompt = '') {
    const clean = String(userPrompt || '').toLowerCase();
    if (/\b(mania|4k|7k)\b/.test(clean)) return 'mania';
    if (/\b(taiko)\b/.test(clean)) return 'taiko';
    if (/\b(catch|ctb|fruits)\b/.test(clean)) return 'fruits';
    return 'osu';
}

async function fetchRecentPlayWithCache(osuTarget, cacheMs, mode = 'osu') {
    const key = `${String(osuTarget || '').toLowerCase()}:${mode}`;
    if (!osuTarget) return '';

    const cached = recentPlayCache.get(key);
    if (cached && (Date.now() - cached.fetchedAt < cacheMs)) {
        return cached.line;
    }

    try {
        const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('RecentPlay timeout')), 2500));
        const data = await Promise.race([
            getUserRecentPlay(osuTarget, mode),
            timeoutPromise
        ]);
        const line = formatRecentPlayOneLiner(data);
        recentPlayCache.set(key, { line, fetchedAt: Date.now() });
        return line;
    } catch {
        return '';
    }
}

/**
 * 1. CHIỀU IN-GAME ➔ DISCORD:
 * Tổng hợp tình hình in-game của user đã .link để Yue trên Discord đọc được
 */
export async function buildInGameContextForDiscord(discordId, userPrompt = '') {
    const cfg = botConfig.osuBridge || {};
    if (cfg.enabled === false || !discordId) return '';

    const acc = getLinkedOsuAccount(discordId);
    if (!acc || (!acc.userId && !acc.username)) return '';

    const lines = [];
    const activity = getPlayerActivity({ userId: acc.userId, username: acc.username });

    if (activity?.inLobby?.matchId) {
        const roomDesc = activity.inLobby.roomName
            ? `${activity.inLobby.roomName} (#${activity.inLobby.matchId})`
            : `phòng #${activity.inLobby.matchId}`;
        lines.push(`- Trạng thái hiện tại: Đang ở trong ${roomDesc}`);
    }

    if (activity?.events && activity.events.length > 0) {
        const recentEvents = activity.events.slice(-4).reverse().map(ev => {
            const ago = formatMinutesAgo(ev.timestamp);
            return `${ev.summary}${ago ? ` (${ago})` : ''}`;
        });
        lines.push(`- Hoạt động Multi/PM gần đây:\n  • ${recentEvents.join('\n  • ')}`);
    }

    try {
        const standing = getPlayerStandingsSummary(acc.userId || acc.username);
        if (standing?.found && (standing.todayRank || standing.weeklyRank)) {
            const parts = [];
            if (standing.todayRank && standing.todayRecord) {
                parts.push(`Hôm nay #${standing.todayRank}/${standing.todayTotal} (${standing.todayRecord.pp}pp - ${standing.todayRecord.mapTitle})`);
            }
            if (standing.weeklyRank && standing.weeklyRecord) {
                parts.push(`Tuần #${standing.weeklyRank} (${standing.weeklyRecord.pp}pp)`);
            }
            if (parts.length > 0) {
                lines.push(`- BXH Multi 24/7: ${parts.join(' | ')}`);
            }
        }
    } catch {}

    if (cfg.lazyFetchRecentPlay !== false && shouldLazyFetchRecentPlay(userPrompt)) {
        const cacheMs = cfg.recentCacheMs ?? (2 * 60 * 1000);
        const inferredMode = inferModeFromPrompt(userPrompt);
        const recentLine = await fetchRecentPlayWithCache(acc.userId || acc.username, cacheMs, inferredMode);
        if (recentLine) {
            lines.push(`- Play solo/Bancho mới nhất vừa tra được: ${recentLine}`);
        }
    }

    const header = `[TÌNH HÌNH IN-GAME OSU! CỦA USER NÀY (Đã link: ${acc.username}${acc.userId ? ` | UID: ${acc.userId}` : ''})]:`;
    if (lines.length === 0) {
        return `${header}\n- Đã liên kết tài khoản osu!, hiện chưa ghi nhận hoạt động Multi 24/7 nào trong 24h qua.`;
    }
    return `${header}\n${lines.join('\n')}`;
}

/**
 * 2. CHIỀU DISCORD ➔ IN-GAME:
 * Tra ngược từ username/UID osu! sang hồ sơ Discord (hảo cảm, ký ức, chủ đề vừa nói)
 */
export function buildDiscordContextForInGame(osuUsernameOrId) {
    const cfg = botConfig.osuBridge || {};
    if (cfg.enabled === false || !osuUsernameOrId) return null;

    const linked = findUserByAnyNameOrId(osuUsernameOrId);
    if (!linked?.discordId) return null;

    const discordId = linked.discordId;
    const parts = [];

    try {
        const aff = memoryProvider.getAffection(discordId);
        if (aff) {
            parts.push(`Hảo cảm Discord: ${aff.score} EXP (${aff.level})`);
        }
    } catch {}

    try {
        const serverMems = selectRelevantMemories(discordId, discordId, 'DM') || [];
        const dmMems = getDmMemoriesForContext(discordId, 3) || [];
        const combined = [...dmMems, ...serverMems].slice(0, 3);
        if (combined.length > 0) {
            parts.push(`Ký ức: ${combined.join('; ')}`);
        }
    } catch {}

    try {
        const dmData = loadDmUserMemory(discordId);
        if (dmData?.topicSummary) {
            parts.push(`DM gần nhất: ${dmData.topicSummary}`);
        }
    } catch {}

    if (parts.length === 0) return null;
    return parts.join(' | ').slice(0, 350);
}
