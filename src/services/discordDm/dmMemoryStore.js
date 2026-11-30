import fs from 'fs';
import path from 'path';
import { safeReadJSON, safeWriteJSON } from '../../domains/shared/storage/safeStorage.js';

export const DM_MEMORIES_DIR = path.resolve('data/dmMemories');

const MAX_HISTORY_MESSAGES = 30;
const MAX_USER_MEMORIES = 60;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

function ensureDmMemoriesDir() {
    if (!fs.existsSync(DM_MEMORIES_DIR)) {
        fs.mkdirSync(DM_MEMORIES_DIR, { recursive: true });
    }
}

export function sanitizeDiscordId(discordId) {
    return String(discordId || '').replace(/[^0-9]/g, '');
}

export function getDmMemoryFilePath(discordId) {
    const cleanId = sanitizeDiscordId(discordId);
    if (!cleanId) throw new Error('Invalid Discord User ID for DM memory');
    return path.join(DM_MEMORIES_DIR, `${cleanId}.json`);
}

function createEmptyUserMemory(discordId, username = '') {
    const now = Date.now();
    return {
        discordId: sanitizeDiscordId(discordId),
        username: String(username || '').trim(),
        createdAt: now,
        updatedAt: now,
        topicSummary: '',
        memories: [],
        history: []
    };
}

function pruneExpiredMemories(memories, now = Date.now()) {
    if (!Array.isArray(memories)) return { list: [], changed: false };
    const filtered = memories.filter(m => m && m.key && m.value && (!m.expiresAt || now < m.expiresAt));
    return {
        list: filtered,
        changed: filtered.length !== memories.length
    };
}

/**
 * Đọc file ký ức & lịch sử DM riêng của từng người dùng (`data/dmMemories/<discordId>.json`)
 */
export function loadDmUserMemory(discordId, username = '') {
    ensureDmMemoriesDir();
    const filePath = getDmMemoryFilePath(discordId);
    const fallback = createEmptyUserMemory(discordId, username);
    const data = safeReadJSON(filePath, fallback);

    const { list: activeMemories, changed: expiredRemoved } = pruneExpiredMemories(data?.memories);
    const normalized = {
        discordId: sanitizeDiscordId(discordId),
        username: String(username || data?.username || '').trim(),
        createdAt: data?.createdAt || Date.now(),
        updatedAt: data?.updatedAt || Date.now(),
        topicSummary: typeof data?.topicSummary === 'string' ? data.topicSummary : '',
        memories: activeMemories,
        history: Array.isArray(data?.history) ? data.history.slice(-MAX_HISTORY_MESSAGES) : []
    };

    if (expiredRemoved) {
        safeWriteJSON(filePath, normalized);
    }

    return normalized;
}

export function saveDmUserMemory(discordId, memoryData) {
    ensureDmMemoriesDir();
    const filePath = getDmMemoryFilePath(discordId);
    const updated = {
        ...memoryData,
        discordId: sanitizeDiscordId(discordId),
        updatedAt: Date.now()
    };
    safeWriteJSON(filePath, updated);
    return updated;
}

/**
 * Ghi thêm 1 lượt chat ('user' hoặc 'model') vào lịch sử riêng của người dùng DM
 */
export function appendDmHistory(discordId, username, role, text) {
    const cleanText = String(text || '').trim();
    if (!cleanText) return null;

    const data = loadDmUserMemory(discordId, username);
    const safeRole = role === 'model' ? 'model' : 'user';
    data.history.push({
        role: safeRole,
        text: cleanText.slice(0, 1500),
        timestamp: Date.now()
    });

    if (data.history.length > MAX_HISTORY_MESSAGES) {
        data.history = data.history.slice(-MAX_HISTORY_MESSAGES);
    }

    return saveDmUserMemory(discordId, data);
}

/**
 * Trả về mảng lịch sử chuẩn Gemini `startChat`:
 * - Gộp các lượt cùng `role` liền kề
 * - Luôn bắt đầu bằng lượt `'user'`
 */
export function getDmFormattedHistory(discordId, limit = 20) {
    const data = loadDmUserMemory(discordId);
    const raw = (data.history || []).slice(-limit);
    if (raw.length === 0) return [];

    const merged = [];
    for (const item of raw) {
        if (!item || !item.text) continue;
        const role = item.role === 'model' ? 'model' : 'user';
        const last = merged[merged.length - 1];
        if (last && last.role === role) {
            last.parts[0].text += `\n${item.text}`;
        } else {
            merged.push({
                role,
                parts: [{ text: item.text }]
            });
        }
    }

    while (merged.length > 0 && merged[0].role !== 'user') {
        merged.shift();
    }

    return merged;
}

/**
 * Lưu hoặc xóa (suppress) 1 ký ức cá nhân vào kho DM riêng của người dùng
 */
export function applyDmMemoryCandidate(discordId, username, candidate) {
    if (!candidate || typeof candidate !== 'object') return null;

    const action = String(candidate.action || 'add').toLowerCase();
    const rawKey = candidate.fact?.key || candidate.key;
    const rawValue = candidate.fact?.value || candidate.value;
    const key = String(rawKey || '').trim().toLowerCase().replace(/[^a-z0-9_.-]+/g, '_').slice(0, 64);
    if (!key) return null;

    const data = loadDmUserMemory(discordId, username);

    if (action === 'suppress' || action === 'delete' || action === 'remove') {
        const beforeLen = data.memories.length;
        data.memories = data.memories.filter(m => m.key !== key);
        if (data.memories.length !== beforeLen) {
            saveDmUserMemory(discordId, data);
            return `-${key}`;
        }
        return null;
    }

    const cleanValue = String(rawValue || '').trim().slice(0, 300);
    if (!cleanValue) return null;

    const now = Date.now();
    const type = ['permanent', 'medium', 'ephemeral'].includes(candidate.type) ? candidate.type : 'medium';
    const importance = Math.max(1, Math.min(10, Number(candidate.importance) || 5));

    let expiresAt = null;
    if (type === 'medium') {
        const days = Number(candidate.durationDays) > 0 ? Number(candidate.durationDays) : 60;
        expiresAt = now + (days * ONE_DAY_MS);
    } else if (type === 'ephemeral') {
        const days = Number(candidate.durationDays) > 0 ? Number(candidate.durationDays) : 3;
        expiresAt = now + (days * ONE_DAY_MS);
    }

    const entry = {
        key,
        value: cleanValue,
        category: String(candidate.category || 'identity'),
        type,
        importance,
        createdAt: now,
        updatedAt: now,
        expiresAt
    };

    const existingIdx = data.memories.findIndex(m => m.key === key);
    if (existingIdx !== -1) {
        entry.createdAt = data.memories[existingIdx].createdAt || now;
        data.memories[existingIdx] = entry;
    } else {
        data.memories.push(entry);
    }

    data.memories.sort((a, b) => (b.importance || 0) - (a.importance || 0) || (b.updatedAt || 0) - (a.updatedAt || 0));
    data.memories = data.memories.slice(0, MAX_USER_MEMORIES);
    saveDmUserMemory(discordId, data);
    return `+${key}`;
}

/**
 * Xuất danh sách chuỗi ký ức để bơm thẳng vào `runtimeContext.user.importantMemories`
 */
export function getDmMemoriesForContext(discordId, limit = 15) {
    const data = loadDmUserMemory(discordId);
    return (data.memories || [])
        .slice(0, limit)
        .map(m => `[${m.category || 'note'}] ${m.key}: ${m.value}`);
}

export function updateDmTopicSummary(discordId, userText, replyText) {
    const cleanUser = String(userText || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const cleanReply = String(replyText || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!cleanUser && !cleanReply) return null;

    const data = loadDmUserMemory(discordId);
    data.topicSummary = `User: "${cleanUser}" -> Yue: "${cleanReply}"`;
    return saveDmUserMemory(discordId, data);
}
