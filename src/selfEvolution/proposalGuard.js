import {
    normalizeTopicKey,
    findProposalByTopic,
    getDailyAutoProposalTimestamps
} from './evolutionStore.js';

export { normalizeTopicKey };

const DEFAULT_POST_DONE_GRACE_MS = 30 * 60 * 1000;
const DEFAULT_REOPEN_COOLDOWN_MS = 2 * 60 * 60 * 1000;

/**
 * Kiểm tra điều kiện chống spam, chống trùng lặp & phát hiện lỗi TÁI PHÁT SAU KHI DONE
 * @param {string} topicKey
 * @param {number|object} signalOrCount Object signal đầy đủ hoặc số count (tương thích ngược)
 * @param {object} cfg
 * @returns {{ allowed: boolean, reason: string, isRegression?: boolean, previousProposal?: object, postDoneCount?: number }}
 */
export function canCreateAutoProposal(topicKey, signalOrCount = 0, cfg = {}) {
    const isSignalObj = signalOrCount && typeof signalOrCount === 'object';
    const signalObj = isSignalObj ? signalOrCount : null;
    const signalCount = isSignalObj ? (signalObj.count || 0) : (Number(signalOrCount) || 0);

    const minSignalCount = cfg.minSignalCount ?? 3;
    const maxPerDay = cfg.maxProposalsPerDay ?? 2;
    const minIntervalMs = cfg.minIntervalMs ?? (6 * 60 * 60 * 1000);
    const graceMs = cfg.postDoneGraceMs ?? DEFAULT_POST_DONE_GRACE_MS;
    const reopenCooldownMs = cfg.reopenCooldownMs ?? DEFAULT_REOPEN_COOLDOWN_MS;
    const regressionMinCount = cfg.regressionMinCount ?? 1;
    const now = Date.now();

    const existing = findProposalByTopic(topicKey);

    // 1. Các trạng thái đang mở / đang thảo luận / vừa mở lại / bị từ chối -> không spam thêm
    if (existing && ['open', 'discussing', 'reopened'].includes(existing.status)) {
        return { allowed: false, reason: `duplicate_status_${existing.status}` };
    }
    if (existing && existing.status === 'rejected') {
        return { allowed: false, reason: 'duplicate_status_rejected' };
    }

    const recentTimestamps = getDailyAutoProposalTimestamps();

    // 2. Cơ chế Post-Fix Watch: nếu đã bấm .done nhưng lỗi lại tái phát sau thời gian ân hạn
    if (existing && existing.status === 'done') {
        const resolvedAt = existing.resolvedAt || existing.updatedAt || existing.createdAt || 0;
        if (now - resolvedAt < graceMs) {
            return { allowed: false, reason: 'post_done_grace_period' };
        }

        if (existing.lastReopenedAt && (now - existing.lastReopenedAt < reopenCooldownMs)) {
            return { allowed: false, reason: 'reopen_cooldown_active' };
        }

        const baseline = existing.baselineSignalCount ?? signalObj?.countAtDone ?? 0;
        let postDoneCount = signalObj?.postDoneCount ?? existing.postDoneOccurrences ?? 0;
        if (
            postDoneCount === 0 &&
            signalObj?.lastSeenAt &&
            signalObj.lastSeenAt > resolvedAt + graceMs &&
            signalCount > baseline
        ) {
            postDoneCount = signalCount - baseline;
        }

        if (postDoneCount < regressionMinCount) {
            return { allowed: false, reason: `monitoring_post_done (${postDoneCount}/${regressionMinCount})` };
        }

        // Cho phép +1 suất khẩn cấp mỗi ngày nếu là lỗi tái phát sau khi đã đánh dấu Done
        if (recentTimestamps.length >= (maxPerDay + 1)) {
            return { allowed: false, reason: `regression_daily_cap_reached (${recentTimestamps.length}/${maxPerDay + 1})` };
        }

        return {
            allowed: true,
            reason: 'regression_after_done',
            isRegression: true,
            previousProposal: existing,
            postDoneCount
        };
    }

    // 3. Đề xuất mới hoàn toàn
    if (signalCount < minSignalCount) {
        return { allowed: false, reason: `below_threshold (${signalCount}/${minSignalCount})` };
    }

    if (recentTimestamps.length >= maxPerDay) {
        return { allowed: false, reason: `daily_cap_reached (${recentTimestamps.length}/${maxPerDay})` };
    }

    if (recentTimestamps.length > 0) {
        const latestTs = Math.max(...recentTimestamps);
        if (now - latestTs < minIntervalMs) {
            return { allowed: false, reason: 'cooldown_active' };
        }
    }

    return { allowed: true, reason: 'ok', isRegression: false };
}
