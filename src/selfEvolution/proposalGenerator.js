import { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { askYue } from '../services/aiService.js';
import { botConfig } from '../domains/shared/config/botConfig.js';
import { gatherCodeContextForTopic } from './repoReader.js';
import { saveProposal } from './evolutionStore.js';

export function buildProposalActionComponents(proposalId, disabledDone = false) {
    return [
        new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId(`evo_done:${proposalId}`)
                .setLabel('Done')
                .setEmoji('✅')
                .setStyle(ButtonStyle.Success)
                .setDisabled(disabledDone),
            new ButtonBuilder()
                .setCustomId(`evo_spec:${proposalId}`)
                .setLabel('Xuất Spec')
                .setEmoji('📋')
                .setStyle(ButtonStyle.Primary),
            new ButtonBuilder()
                .setCustomId(`evo_reject:${proposalId}`)
                .setLabel('Reject')
                .setEmoji('🚫')
                .setStyle(ButtonStyle.Secondary)
        )
    ];
}

function buildFallbackPrompt({ topic, summary, branch, relatedFiles, samples, isRegression = false, previousPrompt = '' }) {
    const filesText = relatedFiles.length > 0
        ? relatedFiles.map(f => `  - \`${f}\`: kiểm tra logic liên quan đến vấn đề này`).join('\n')
        : '  - `src/...`: kiểm tra module liên quan';
    const sampleNote = samples && samples.length > 0
        ? ` (Ví dụ gần nhất: ${samples[samples.length - 1]})`
        : '';
    const regressionHeader = isRegression
        ? `\n- Cảnh báo tái phát: Đề xuất trước đã được đánh dấu DONE nhưng lỗi vẫn tái phát thực tế.${previousPrompt ? ' Cần kiểm tra lại nguyên nhân gốc hoặc code chưa được áp dụng đúng chỗ.' : ''}`
        : '';

    return `[YUE UPGRADE TASK | Branch: ${branch}]
- Mục tiêu: Xử lý${isRegression ? ' TRIỆT ĐỂ lỗi tái phát' : ' và cải thiện vấn đề'} "${topic}"
- Bối cảnh thực tế: ${summary || topic}${sampleNote}${regressionHeader}
- File & hàm liên quan (trên nhánh ${branch}):
${filesText}
- Yêu cầu triển khai:
  1. Kiểm tra nguyên nhân gốc tại file và dòng được trích trong stack trace.
  2. Bổ sung xử lý triệt để mọi trường hợp biên để lỗi không tái phát lại.
- Ràng buộc & Kiểm tra:
  - Giữ tương thích ngược, không phá vỡ lệnh hiện tại
  - Kiểm tra bằng \`node --check\` và unit test`;
}

function parseArchitectJson(raw) {
    if (!raw) return null;
    if (typeof raw === 'object') return raw;
    try {
        return JSON.parse(raw);
    } catch {
        return null;
    }
}

/**
 * Dùng AI đọc code nhánh `dev` + tín hiệu thực tế -> sinh phân tích & khối Copy-Paste Prompt
 */
export async function generateUpgradeProposal({
    topic,
    summary = '',
    signalCount = 1,
    samples = [],
    cfg = botConfig.selfEvolution || {},
    isRegression = false,
    previousProposal = null,
    postDoneCount = 0
}) {
    const hints = [
        ...(Array.isArray(samples) ? samples : []),
        ...(Array.isArray(previousProposal?.relatedFiles) ? previousProposal.relatedFiles : [])
    ].join('\n');

    const { repo, branch, relatedFiles, syncReport, codeContext } = await gatherCodeContextForTopic(`${topic} ${summary}`, cfg, hints);

    let userPrompt;
    let proposalSummary = summary;

    if (isRegression && previousProposal) {
        const resolvedStr = previousProposal.resolvedAt
            ? new Date(previousProposal.resolvedAt).toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' })
            : 'trước đó';
        userPrompt = [
            `CẢNH BÁO TÁI PHÁT LỖI SAU KHI ĐÃ DONE: Chủ đề "${previousProposal.title || topic}" đã được Katashi đánh dấu DONE lúc ${resolvedStr}, nhưng lỗi vẫn tái phát thêm ${postDoneCount || 1} lần sau thời gian ân hạn.`,
            summary ? `Tín hiệu lỗi mới nhất: ${summary}` : '',
            samples && samples.length > 0 ? `Log / Stack trace mới nhất:\n${samples.join('\n')}` : '',
            syncReport ? `Trạng thái đồng bộ giữa bot đang chạy và nhánh ${branch}: ${syncReport}` : '',
            'Hãy đối chiếu [MÃ NGUỒN THỰC TẾ] với [ĐỀ XUẤT TRƯỚC ĐÓ] để xác định:',
            '1) Bản fix cũ đã có trong code chưa hay bot chưa pull/restart (hoặc fix cũ chưa trúng nguyên nhân gốc / bỏ sót nhánh khác)?',
            '2) Phân tích ngắn gọn sự khác biệt và xuất copyPastePrompt nâng cấp v2 chuẩn [YUE UPGRADE TASK | Branch: dev] để xử lý dứt điểm.'
        ].filter(Boolean).join('\n');
        proposalSummary = `${summary}\n\n[ĐỀ XUẤT TRƯỚC ĐÓ ĐÃ BẤM DONE]:\n${previousProposal.analysis || ''}\n${previousProposal.copyPastePrompt || ''}`;
    } else {
        userPrompt = [
            `Hãy phân tích đề xuất nâng cấp cho chủ đề: "${topic}".`,
            summary ? `Mô tả / Bối cảnh thực tế (gặp ${signalCount} lần): ${summary}` : '',
            samples && samples.length > 0 ? `Mẫu thực tế / Stack trace: ${samples.join(' | ')}` : '',
            'Hãy xuất title, analysis ngắn gọn và copyPastePrompt đúng chuẩn [YUE UPGRADE TASK | Branch: dev].'
        ].filter(Boolean).join('\n');
    }

    let parsed = null;
    try {
        const rawRes = await askYue('dev_architect_proposer', 'Katashi', userPrompt, null, false, {
            mode: 'dev_architect',
            repo,
            branch,
            topic: previousProposal?.title || topic,
            proposalSummary,
            codeContext
        });
        parsed = parseArchitectJson(rawRes);
    } catch (err) {
        console.warn('[SelfEvolution ProposalGenerator] Fallback template due to AI error:', err.message);
    }

    const title = (parsed?.title || previousProposal?.title || topic || 'Đề xuất nâng cấp Yue').slice(0, 80);
    const analysis = (parsed?.analysis || parsed?.reply || summary || 'Phát hiện tín hiệu cần kiểm tra và nâng cấp trên nhánh dev.').slice(0, 1200);
    const copyPastePrompt = (parsed?.copyPastePrompt && parsed.copyPastePrompt.includes('[YUE UPGRADE TASK'))
        ? parsed.copyPastePrompt
        : buildFallbackPrompt({
            topic: title,
            summary,
            branch,
            relatedFiles,
            samples,
            isRegression,
            previousPrompt: previousProposal?.copyPastePrompt || ''
        });

    return {
        title,
        topicKey: previousProposal?.topicKey || topic,
        analysis,
        copyPastePrompt,
        relatedFiles,
        signalCount,
        postDoneCount,
        isRegression,
        previousProposal,
        syncReport,
        repo,
        branch
    };
}

/**
 * Đăng đề xuất mới (hoặc cảnh báo tái phát vào Thread cũ) kèm nút bấm Done / Xuất Spec / Reject
 */
export async function publishProposalToDiscord(client, proposalData, cfg = botConfig.selfEvolution || {}, sourceType = 'auto') {
    const targetChannelId = cfg.channelId || process.env.ADMIN_EVOLUTION_CHANNEL_ID || process.env.ADMIN_DEBUG_CHANNEL_ID;
    if (!client || !targetChannelId) {
        console.warn('[SelfEvolution] ⚠️ Chưa cấu hình ADMIN_EVOLUTION_CHANNEL_ID / ADMIN_DEBUG_CHANNEL_ID.');
        return null;
    }

    const filesText = proposalData.relatedFiles?.length > 0
        ? proposalData.relatedFiles.map(f => `• \`${f}\``).join('\n')
        : '• *(Chưa khoanh vùng được file cụ thể)*';

    // 🔄 TRƯỜNG HỢP TÁI PHÁT SAU KHI ĐÃ BẤM .DONE
    if (proposalData.isRegression && proposalData.previousProposal) {
        const prev = proposalData.previousProposal;
        const reopenCount = (prev.reopenCount || 0) + 1;
        const proposalId = prev.id;
        const components = buildProposalActionComponents(proposalId, false);

        const regressionEmbed = new EmbedBuilder()
            .setColor(0xE74C3C)
            .setTitle(`🔄 [CẢNH BÁO TÁI PHÁT SAU DONE • Lần #${reopenCount}] ${proposalData.title}`.slice(0, 256))
            .setDescription(proposalData.analysis.slice(0, 1800))
            .addFields(
                { name: '📊 Tái phát thực tế', value: `+${proposalData.postDoneCount || 1} lần sau khi bấm Done (Tổng: ${proposalData.signalCount || 1})`, inline: true },
                { name: '🌿 Nhánh tham chiếu', value: `\`${proposalData.repo || 'faith01628/Yue'}\` (\`${proposalData.branch || 'dev'}\`)`, inline: true },
                { name: '🔍 Sync Code Host vs Dev', value: (proposalData.syncReport || 'Chưa xác định').slice(0, 1000), inline: false },
                { name: '📂 File liên quan', value: filesText.slice(0, 1000), inline: false }
            )
            .setFooter({ text: 'Bấm nút bên dưới hoặc gõ .spec | .done | .reject' })
            .setTimestamp();

        const promptBody =
            `📋 **Prompt v2 xử lý triệt để (Copy-Paste ngay):**\n\`\`\`markdown\n${proposalData.copyPastePrompt.slice(0, 1750)}\n\`\`\`\n` +
            `🔄 *Lỗi này đã tái phát sau khi được đánh dấu DONE. Nếu mới sửa mà chưa pull/restart server thì đợi hoặc bấm **Done** lại sau khi deploy nhé!*`;

        if (prev.threadId) {
            try {
                const existingThread = await client.channels.fetch(prev.threadId).catch(() => null);
                if (existingThread && existingThread.isTextBased()) {
                    if (existingThread.archived && typeof existingThread.setArchived === 'function') {
                        await existingThread.setArchived(false).catch(() => {});
                    }
                    await existingThread.send({ embeds: [regressionEmbed] });
                    await existingThread.send({ content: promptBody, components });

                    const parentChannel = await client.channels.fetch(prev.channelId || targetChannelId).catch(() => null);
                    if (parentChannel && parentChannel.isTextBased()) {
                        await parentChannel.send(
                            `🔄 **CẢNH BÁO TÁI PHÁT LỖI:** Đề xuất **${proposalData.title}** (từng bấm \`DONE\`) vừa gặp lại +${proposalData.postDoneCount || 1} lần!\n👉 Yue đã đọc lại code và cập nhật hướng fix mới tại Thread: <#${existingThread.id}>`
                        ).catch(() => {});
                    }

                    return saveProposal({
                        ...prev,
                        id: proposalId,
                        topicKey: proposalData.topicKey || prev.topicKey,
                        title: proposalData.title,
                        status: 'reopened',
                        reopenCount,
                        lastReopenedAt: Date.now(),
                        postDoneOccurrences: proposalData.postDoneCount || prev.postDoneOccurrences || 1,
                        previousAnalysis: prev.analysis || '',
                        previousPrompt: prev.copyPastePrompt || '',
                        analysis: proposalData.analysis,
                        copyPastePrompt: proposalData.copyPastePrompt,
                        relatedFiles: proposalData.relatedFiles
                    });
                }
            } catch (reErr) {
                console.warn('[SelfEvolution Reopen Thread Fallback]:', reErr.message);
            }
        }
    }

    const channel = await client.channels.fetch(targetChannelId).catch(() => null);
    if (!channel || !channel.isTextBased()) return null;

    const isRegressionFallback = Boolean(proposalData.isRegression && proposalData.previousProposal);
    const prev = proposalData.previousProposal || null;
    const reopenCount = isRegressionFallback ? ((prev?.reopenCount || 0) + 1) : 0;
    const proposalId = prev?.id || `prop_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const components = buildProposalActionComponents(proposalId, false);

    const embed = new EmbedBuilder()
        .setColor(isRegressionFallback ? 0xE74C3C : (sourceType === 'auto' ? 0xF39C12 : 0x9B59B6))
        .setTitle(
            (isRegressionFallback
                ? `🔄 [TÁI PHÁT SAU DONE • #${reopenCount}] ${proposalData.title}`
                : `🧠 [YUE TỰ ĐỀ XUẤT NÂNG CẤP] ${proposalData.title}`).slice(0, 256)
        )
        .setDescription(proposalData.analysis.slice(0, 1800))
        .addFields(
            { name: '📊 Tín hiệu thực tế', value: `${proposalData.signalCount || 1} lần (${sourceType === 'auto' ? 'Tự động phát hiện' : 'Chủ động yêu cầu'})`, inline: true },
            { name: '🌿 Nhánh tham chiếu', value: `\`${proposalData.repo || 'faith01628/Yue'}\` (\`${proposalData.branch || 'dev'}\`)`, inline: true },
            { name: '📂 File liên quan', value: filesText.slice(0, 1000), inline: false }
        )
        .setFooter({ text: 'Vào Thread bên dưới để trao đổi với Yue • Lệnh: .spec | .done | .reject' })
        .setTimestamp();

    const msg = await channel.send({ embeds: [embed] });
    let thread = null;

    if (typeof msg.startThread === 'function') {
        try {
            thread = await msg.startThread({
                name: `${isRegressionFallback ? '🔄' : '💡'} ${proposalData.title}`.slice(0, 95),
                autoArchiveDuration: 1440
            });
        } catch (tErr) {
            console.warn('[SelfEvolution] Không thể mở Thread tự động:', tErr.message);
        }
    }

    const targetBox = thread || channel;
    await targetBox.send({
        content:
            `📋 **Prompt chuẩn sẵn sàng Copy-Paste:**\n\`\`\`markdown\n${proposalData.copyPastePrompt.slice(0, 1750)}\n\`\`\`\n` +
            `💬 *Katashi có thể nhắn trực tiếp trong Thread này để bàn thêm với tui, hoặc bấm nhanh các nút bên dưới (\`.spec\` / \`.done\` / \`.reject\`)!*`,
        components
    });

    return saveProposal({
        ...(prev || {}),
        id: proposalId,
        topicKey: proposalData.topicKey || proposalData.title,
        title: proposalData.title,
        status: isRegressionFallback ? 'reopened' : 'open',
        sourceType,
        channelId: channel.id,
        messageId: msg.id,
        threadId: thread?.id || null,
        reopenCount,
        lastReopenedAt: isRegressionFallback ? Date.now() : (prev?.lastReopenedAt || null),
        previousAnalysis: isRegressionFallback ? (prev?.analysis || '') : '',
        previousPrompt: isRegressionFallback ? (prev?.copyPastePrompt || '') : '',
        analysis: proposalData.analysis,
        copyPastePrompt: proposalData.copyPastePrompt,
        relatedFiles: proposalData.relatedFiles
    });
}
