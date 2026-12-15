import fs from 'fs';
import path from 'path';
import { safeReadJSON, safeWriteJSON } from '../domains/shared/storage/safeStorage.js';
import { botConfig } from '../domains/shared/config/botConfig.js';

export const EVOLUTION_DIR = path.resolve('data/evolution');
export const SIGNALS_FILE = path.join(EVOLUTION_DIR, 'signals.json');
export const PROPOSALS_FILE = path.join(EVOLUTION_DIR, 'proposals.json');
export const LESSONS_FILE = path.join(EVOLUTION_DIR, 'lessons.json');

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const SIGNAL_RETENTION_MS = 30 * ONE_DAY_MS;
const DEFAULT_POST_DONE_GRACE_MS = 30 * 60 * 1000;
const MAX_SIGNALS = 100;
const MAX_SAMPLES_PER_SIGNAL = 5;
const MAX_SAMPLE_LENGTH = 450;

function ensureEvolutionDir() {
    if (!fs.existsSync(EVOLUTION_DIR)) {
        fs.mkdirSync(EVOLUTION_DIR, { recursive: true });
    }
}

export function normalizeTopicKey(text) {
    return String(text || '')
        .toLowerCase()
        .replace(/đ/g, 'd')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 64) || 'general_issue';
}

function readProposalsStore() {
    ensureEvolutionDir();
    const raw = safeReadJSON(PROPOSALS_FILE, { items: [], autoProposalTimestamps: [] });
    if (Array.isArray(raw)) {
        return { items: raw, autoProposalTimestamps: [] };
    }
    return {
        items: Array.isArray(raw?.items) ? raw.items : [],
        autoProposalTimestamps: Array.isArray(raw?.autoProposalTimestamps) ? raw.autoProposalTimestamps : []
    };
}

function writeProposalsStore(store) {
    ensureEvolutionDir();
    return safeWriteJSON(PROPOSALS_FILE, store);
}

/**
 * Ghi nhận 1 tín hiệu thực tế (lỗi lặp lại, thiếu tính năng, nhầm lệnh...)
 * Nếu chủ đề từng được đánh dấu .done và tái phát sau thời gian ân hạn -> tăng bộ đếm hậu kiểm (postDoneCount).
 */
export function recordSignal({ type = 'error', key = '', summary = '', source = 'system', sample = '' } = {}) {
    ensureEvolutionDir();
    const topicKey = normalizeTopicKey(key || summary);
    const data = safeReadJSON(SIGNALS_FILE, { items: [] });
    const now = Date.now();
    const items = (Array.isArray(data?.items) ? data.items : [])
        .filter(i => i && (!i.lastSeenAt || (now - i.lastSeenAt <= SIGNAL_RETENTION_MS)));

    const sampleStr = String(sample || summary || '').trim().slice(0, MAX_SAMPLE_LENGTH);
    let existing = items.find(i => i.topicKey === topicKey);

    if (existing) {
        existing.count = (existing.count || 1) + 1;
        existing.lastSeenAt = now;
        if (summary) existing.summary = String(summary).slice(0, 500);
        if (sampleStr && (!Array.isArray(existing.samples) || !existing.samples.includes(sampleStr))) {
            existing.samples = [...(existing.samples || []), sampleStr].slice(-MAX_SAMPLES_PER_SIGNAL);
        }
    } else {
        existing = {
            topicKey,
            type,
            key: String(key || topicKey).slice(0, 120),
            summary: String(summary || key || '').slice(0, 500),
            source,
            count: 1,
            samples: sampleStr ? [sampleStr] : [],
            firstSeenAt: now,
            lastSeenAt: now
        };
        items.push(existing);
    }

    // 🔄 Post-Fix Watch: Kiểm tra nếu lỗi này từng có đề xuất đã bấm .done
    try {
        const store = readProposalsStore();
        const relatedProposal = store.items.find(p => p.topicKey === topicKey);
        if (relatedProposal && relatedProposal.status === 'done') {
            const resolvedAt = relatedProposal.resolvedAt || relatedProposal.updatedAt || relatedProposal.createdAt || 0;
            const graceMs = botConfig.selfEvolution?.postDoneGraceMs ?? DEFAULT_POST_DONE_GRACE_MS;
            if (now > resolvedAt + graceMs) {
                existing.postDoneCount = (existing.postDoneCount || 0) + 1;
                if (sampleStr) {
                    const prevPostSamples = Array.isArray(existing.postDoneSamples) ? existing.postDoneSamples : [];
                    if (!prevPostSamples.includes(sampleStr)) {
                        existing.postDoneSamples = [...prevPostSamples, sampleStr].slice(-MAX_SAMPLES_PER_SIGNAL);
                    }
                }
                relatedProposal.postDoneOccurrences = existing.postDoneCount;
                relatedProposal.lastRegressionAt = now;
                relatedProposal.updatedAt = now;
                writeProposalsStore(store);
            }
        }
    } catch {}

    items.sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
    const trimmed = items.slice(0, MAX_SIGNALS);
    safeWriteJSON(SIGNALS_FILE, { items: trimmed });
    return existing;
}

export function getSignals() {
    ensureEvolutionDir();
    const data = safeReadJSON(SIGNALS_FILE, { items: [] });
    return Array.isArray(data?.items) ? data.items : [];
}

export function clearSignal(topicKey) {
    ensureEvolutionDir();
    const norm = normalizeTopicKey(topicKey);
    const items = getSignals().filter(i => i.topicKey !== norm && i.topicKey !== topicKey);
    return safeWriteJSON(SIGNALS_FILE, { items });
}

export function getProposals() {
    return readProposalsStore().items;
}

export function findProposalById(id) {
    if (!id) return null;
    return getProposals().find(p => p.id === id) || null;
}

export function findProposalByTopic(topicKey) {
    const norm = normalizeTopicKey(topicKey);
    const items = getProposals();
    return items.find(p => p.topicKey === norm || p.topicKey === topicKey) || null;
}

export function findProposalByThreadId(threadId) {
    if (!threadId) return null;
    return getProposals().find(p => String(p.threadId) === String(threadId)) || null;
}

export function formatProposalStatusBadge(proposal) {
    if (!proposal) return 'UNKNOWN';
    const status = String(proposal.status || 'open').toLowerCase();
    if (status === 'done') {
        const resolvedAt = proposal.resolvedAt || proposal.updatedAt || proposal.createdAt || 0;
        const verifiedAgeMs = 3 * ONE_DAY_MS;
        if (resolvedAt > 0 && (Date.now() - resolvedAt >= verifiedAgeMs) && !proposal.postDoneOccurrences) {
            return 'DONE • VERIFIED ✅';
        }
        return 'DONE • WATCHING 👀';
    }
    if (status === 'reopened') {
        return `REOPENED 🔄 (x${proposal.reopenCount || 1})`;
    }
    return status.toUpperCase();
}

export function saveProposal(proposal) {
    const store = readProposalsStore();
    const id = proposal.id || `prop_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const existingIdx = store.items.findIndex(p => p.id === id);
    const prev = existingIdx !== -1 ? store.items[existingIdx] : {};

    const record = {
        ...prev,
        ...proposal,
        id,
        topicKey: normalizeTopicKey(proposal.topicKey || prev.topicKey || proposal.title),
        title: proposal.title || prev.title || 'Đề xuất nâng cấp',
        status: proposal.status || prev.status || 'open',
        sourceType: proposal.sourceType || prev.sourceType || 'auto',
        channelId: proposal.channelId ?? prev.channelId ?? null,
        messageId: proposal.messageId ?? prev.messageId ?? null,
        threadId: proposal.threadId ?? prev.threadId ?? null,
        analysis: proposal.analysis ?? prev.analysis ?? '',
        copyPastePrompt: proposal.copyPastePrompt ?? prev.copyPastePrompt ?? '',
        relatedFiles: Array.isArray(proposal.relatedFiles) ? proposal.relatedFiles : (prev.relatedFiles || []),
        reopenCount: proposal.reopenCount ?? prev.reopenCount ?? 0,
        lastReopenedAt: proposal.lastReopenedAt ?? prev.lastReopenedAt ?? null,
        resolvedAt: proposal.resolvedAt ?? prev.resolvedAt ?? null,
        baselineSignalCount: proposal.baselineSignalCount ?? prev.baselineSignalCount ?? 0,
        postDoneOccurrences: proposal.postDoneOccurrences ?? prev.postDoneOccurrences ?? 0,
        previousAnalysis: proposal.previousAnalysis ?? prev.previousAnalysis ?? '',
        previousPrompt: proposal.previousPrompt ?? prev.previousPrompt ?? '',
        createdAt: proposal.createdAt || prev.createdAt || Date.now(),
        updatedAt: Date.now()
    };

    if (existingIdx !== -1) {
        store.items[existingIdx] = record;
    } else {
        store.items.unshift(record);
    }

    writeProposalsStore(store);
    return record;
}

export function updateProposalStatus(idOrThreadId, status, extra = {}) {
    const store = readProposalsStore();
    const target = store.items.find(
        p => p.id === idOrThreadId || (p.threadId && String(p.threadId) === String(idOrThreadId))
    );
    if (!target) return null;

    target.status = status;
    target.updatedAt = Date.now();
    Object.assign(target, extra);

    writeProposalsStore(store);
    return target;
}

/**
 * Đánh dấu đề xuất là DONE và bắt đầu chế độ hậu kiểm (Post-Fix Watch)
 */
export function markProposalDone(idOrThreadId, extra = {}) {
    const now = Date.now();
    const target = findProposalById(idOrThreadId) || findProposalByThreadId(idOrThreadId);
    if (!target) return null;

    ensureEvolutionDir();
    const signalsData = safeReadJSON(SIGNALS_FILE, { items: [] });
    const signals = Array.isArray(signalsData?.items) ? signalsData.items : [];
    const matchingSignal = signals.find(s => s.topicKey === target.topicKey);
    const baselineCount = matchingSignal?.count || 0;

    if (matchingSignal) {
        matchingSignal.resolvedAt = now;
        matchingSignal.countAtDone = baselineCount;
        matchingSignal.postDoneCount = 0;
        matchingSignal.postDoneSamples = [];
        safeWriteJSON(SIGNALS_FILE, { items: signals });
    }

    return updateProposalStatus(target.id, 'done', {
        resolvedAt: now,
        baselineSignalCount: baselineCount,
        postDoneOccurrences: 0,
        lastRegressionAt: null,
        ...extra
    });
}

export function getDailyAutoProposalTimestamps() {
    const store = readProposalsStore();
    const cutoff = Date.now() - ONE_DAY_MS;
    return store.autoProposalTimestamps.filter(ts => typeof ts === 'number' && ts >= cutoff);
}

export function recordAutoProposalTimestamp(ts = Date.now()) {
    const store = readProposalsStore();
    const cutoff = Date.now() - ONE_DAY_MS;
    store.autoProposalTimestamps = store.autoProposalTimestamps
        .filter(t => typeof t === 'number' && t >= cutoff);
    store.autoProposalTimestamps.push(ts);
    writeProposalsStore(store);
    return store.autoProposalTimestamps;
}

export function getLessons() {
    ensureEvolutionDir();
    const data = safeReadJSON(LESSONS_FILE, { items: [] });
    return Array.isArray(data?.items) ? data.items : [];
}

export function addLesson(text, addedBy = 'Katashi') {
    const clean = String(text || '').trim();
    if (!clean) return null;

    ensureEvolutionDir();
    const items = getLessons();
    const existing = items.find(l => l.text.toLowerCase() === clean.toLowerCase());
    if (existing) return existing;

    const entry = {
        id: `L${Date.now().toString(36).toUpperCase()}`,
        text: clean.slice(0, 400),
        addedBy,
        createdAt: Date.now()
    };
    items.unshift(entry);
    safeWriteJSON(LESSONS_FILE, { items: items.slice(0, 50) });
    return entry;
}

export function deleteLesson(idOrIndex) {
    const items = getLessons();
    const target = String(idOrIndex || '').trim().toLowerCase();
    let idx = items.findIndex(l => l.id.toLowerCase() === target);
    if (idx === -1 && /^\d+$/.test(target)) {
        const numIdx = parseInt(target, 10) - 1;
        if (numIdx >= 0 && numIdx < items.length) idx = numIdx;
    }
    if (idx === -1) return null;

    const [removed] = items.splice(idx, 1);
    safeWriteJSON(LESSONS_FILE, { items });
    return removed;
}

export function formatLessonsForPrompt(limit = 8) {
    const items = getLessons().slice(0, limit);
    if (items.length === 0) return '';
    return items.map((l, i) => `${i + 1}. ${l.text}`).join('\n');
}
