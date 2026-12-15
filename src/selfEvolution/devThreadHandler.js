import { botConfig } from '../domains/shared/config/botConfig.js';
import { isOwnerUser } from '../services/ownerAssistantService.js';
import { askYue } from '../services/aiService.js';
import { gatherCodeContextForTopic } from './repoReader.js';
import {
    getLessons,
    addLesson,
    deleteLesson,
    getProposals,
    findProposalById,
    findProposalByThreadId,
    updateProposalStatus,
    markProposalDone,
    formatProposalStatusBadge
} from './evolutionStore.js';
import { generateUpgradeProposal, publishProposalToDiscord, buildProposalActionComponents } from './proposalGenerator.js';

function parseArchitectReply(raw) {
    if (!raw) return null;
    if (typeof raw === 'object') return raw;
    try {
        return JSON.parse(raw);
    } catch {
        return { reply: String(raw) };
    }
}

async function fetchThreadHistoryText(channel, limit = 25) {
    try {
        if (!channel?.messages?.fetch) return '';
        const fetched = await channel.messages.fetch({ limit });
        return Array.from(fetched.values())
            .reverse()
            .filter(m => {
                const text = (m.content || '').trim().toLowerCase();
                return !['.done', '.spec', '.reject'].includes(text);
            })
            .map(m => `${m.author?.bot ? 'Yue' : (m.author?.username || 'Katashi')}: ${m.content || '[Embed]'}`)
            .join('\n')
            .slice(0, 3000);
    } catch {
        return '';
    }
}

async function synthesizeFinalThreadSpec(channel, authorUsername, threadProposal, cfg) {
    const threadHistory = await fetchThreadHistoryText(channel, 25);
    const hints = Array.isArray(threadProposal.relatedFiles) ? threadProposal.relatedFiles.join('\n') : '';
    const { repo, branch, codeContext } = await gatherCodeContextForTopic(`${threadProposal.title} ${threadProposal.analysis}`, cfg, hints);

    try {
        const rawRes = await askYue(
            `dev_spec_${threadProposal.id}`,
            authorUsername,
            'Hãy tổng hợp lại ĐẦY ĐỦ đề xuất ban đầu kết hợp với toàn bộ ý kiến bổ sung và thống nhất mới nhất trong Thread này thành một khối Copy-Paste Prompt [YUE UPGRADE TASK] hoàn chỉnh nhất.',
            null,
            false,
            {
                mode: 'dev_architect',
                repo,
                branch,
                topic: threadProposal.title,
                proposalSummary: `${threadProposal.analysis}\n\n[BẢN PROMPT BAN ĐẦU]:\n${threadProposal.copyPastePrompt || ''}`,
                codeContext,
                threadHistory
            }
        );
        const parsed = parseArchitectReply(rawRes);
        if (parsed?.copyPastePrompt && parsed.copyPastePrompt.trim()) {
            return parsed.copyPastePrompt.trim();
        }
    } catch (err) {
        console.warn('[SelfEvolution Spec Synth Fallback]:', err.message);
    }

    return threadProposal.copyPastePrompt;
}

function buildDoneConfirmationText(graceMinutes = 30) {
    return `✅ Đã đánh dấu đề xuất này là **DONE** (chuyển sang chế độ hậu kiểm **Post-Fix Watch** 👀)!\n` +
        `• Tui sẽ không nhắc lại nếu lỗi đã hết.\n` +
        `• Sau **${graceMinutes} phút** (đủ thời gian ông pull code & restart bot), nếu lỗi này vẫn tái phát thực tế, tui sẽ tự đối chiếu lại code và cảnh báo lại trong Thread này chứ không im lặng bỏ qua nữa.`;
}

/**
 * Xử lý nút bấm nhanh (✅ Done | 📋 Xuất Spec | 🚫 Reject) trên tin nhắn đề xuất Self-Evolution
 */
export async function handleEvolutionButtonInteraction(interaction, client) {
    if (!interaction || !interaction.customId) return false;
    const [action, proposalId] = String(interaction.customId).split(':');
    if (!['evo_done', 'evo_spec', 'evo_reject'].includes(action)) return false;

    if (!isOwnerUser(interaction.user.id)) {
        await interaction.reply({ content: '⛔ Chỉ có Katashi mới dùng được nút quản lý kỹ thuật này nha!', ephemeral: true });
        return true;
    }

    const cfg = botConfig.selfEvolution || {};
    const proposal = findProposalById(proposalId) || findProposalByThreadId(interaction.channelId);
    if (!proposal) {
        await interaction.reply({ content: '❌ Không tìm thấy dữ liệu đề xuất tương ứng trong kho lưu trữ.', ephemeral: true });
        return true;
    }

    if (action === 'evo_done') {
        markProposalDone(proposal.id);
        const graceMins = Math.round((cfg.postDoneGraceMs ?? (30 * 60 * 1000)) / 60000);
        await interaction.reply({ content: buildDoneConfirmationText(graceMins) });
        return true;
    }

    if (action === 'evo_reject') {
        updateProposalStatus(proposal.id, 'rejected');
        await interaction.reply({ content: '🚫 Đã ghi nhận **REJECT**. Tui sẽ bỏ qua và không tự đề xuất lại chủ đề này.' });
        return true;
    }

    if (action === 'evo_spec') {
        await interaction.deferReply();
        const finalPrompt = await synthesizeFinalThreadSpec(interaction.channel, interaction.user.username, proposal, cfg);
        updateProposalStatus(proposal.id, 'discussing', { copyPastePrompt: finalPrompt });
        await interaction.editReply({
            content: `📋 **Bản Spec chốt cuối cùng (Copy-Paste ngay):**\n\`\`\`markdown\n${String(finalPrompt).slice(0, 1750)}\n\`\`\``,
            components: buildProposalActionComponents(proposal.id, false)
        });
        return true;
    }

    return false;
}

/**
 * Xử lý các lệnh & cuộc trò chuyện tự phát triển của Boss trong Discord Admin/Thread
 * @returns {Promise<boolean>} true nếu tin nhắn đã được xử lý bởi module selfEvolution
 */
export async function handleEvolutionMessage(message, client) {
    if (!message || message.author?.bot) return false;
    const cfg = botConfig.selfEvolution || {};
    if (cfg.enabled === false) return false;

    const content = (message.content || '').trim();
    if (!content) return false;

    const firstWord = content.split(/ +/)[0].toLowerCase();
    const argsText = content.split(/ +/).slice(1).join(' ').trim();
    const isBoss = isOwnerUser(message.author.id);

    // 1. Lệnh dạy bài học Tầng 1 & quản lý đề xuất (chỉ Boss/Katashi được phép dùng)
    if (['.teach', '.dayyue'].includes(firstWord)) {
        if (!isBoss) return false;
        if (!argsText) {
            await message.reply('Cú pháp: `.teach <quy tắc / bài học để Yue nhớ và tự sửa sai>`');
            return true;
        }
        const saved = addLesson(argsText, message.author.username);
        await message.reply(`📘 Đã ghi nhớ bài học mới (**${saved.id}**): *"${saved.text}"*\nTui sẽ áp dụng quy tắc này ở các lần trả lời sau!`);
        return true;
    }

    if (['.lessons', '.baihoc'].includes(firstWord)) {
        if (!isBoss) return false;
        const lessons = getLessons();
        if (lessons.length === 0) {
            await message.reply('📘 Hiện chưa có bài học nào trong `data/evolution/lessons.json`. Dùng `.teach <nội dung>` để dạy tui nhé!');
            return true;
        }
        const list = lessons.slice(0, 15).map((l, i) => `${i + 1}. \`${l.id}\` — ${l.text}`).join('\n');
        await message.reply(`📘 **Sổ tay bài học của Yue (${lessons.length}):**\n${list}\n*(Dùng \`.dellesson <số hoặc ID>\` để xóa)*`);
        return true;
    }

    if (['.dellesson', '.xoabaihoc'].includes(firstWord)) {
        if (!isBoss) return false;
        if (!argsText) {
            await message.reply('Cú pháp: `.dellesson <ID hoặc số thứ tự>`');
            return true;
        }
        const removed = deleteLesson(argsText);
        if (removed) {
            await message.reply(`🗑️ Đã xóa bài học \`${removed.id}\`: *"${removed.text}"*`);
        } else {
            await message.reply(`❌ Không tìm thấy bài học \`${argsText}\`.`);
        }
        return true;
    }

    if (['.proposals', '.dexuat'].includes(firstWord)) {
        if (!isBoss) return false;
        const items = getProposals().slice(0, 10);
        if (items.length === 0) {
            await message.reply('🧠 Chưa có đề xuất nâng cấp nào được ghi nhận.');
            return true;
        }
        const lines = items.map(p => {
            const badge = formatProposalStatusBadge(p);
            const postTag = p.postDoneOccurrences > 0 ? ` • tái phát +${p.postDoneOccurrences}` : '';
            return `• \`${badge}${postTag}\` **${p.title}** ${p.threadId ? `(<#${p.threadId}>)` : ''}`;
        }).join('\n');
        await message.reply(`🧠 **Danh sách đề xuất nâng cấp gần nhất:**\n${lines}`);
        return true;
    }

    if (firstWord === '.propose') {
        if (!isBoss) return false;
        if (!argsText) {
            await message.reply('Cú pháp: `.propose <vấn đề hoặc ý tưởng muốn Yue đọc code nhánh dev và lên bản đề xuất>`');
            return true;
        }
        await message.channel.sendTyping();
        const proposalData = await generateUpgradeProposal({
            topic: argsText,
            summary: argsText,
            signalCount: 1,
            samples: [],
            cfg
        });
        const saved = await publishProposalToDiscord(client, proposalData, { ...cfg, channelId: cfg.channelId || message.channel.id }, 'manual');
        if (saved?.threadId) {
            await message.reply(`✅ Đã đọc code nhánh \`${cfg.githubBranch || 'dev'}\` và mở Thread thảo luận riêng tại <#${saved.threadId}>!`);
        } else {
            await message.reply('✅ Đã xuất bản đề xuất nâng cấp.');
        }
        return true;
    }

    // 2. Xử lý hội thoại & lệnh bên trong một Thread Đề Xuất Nâng Cấp
    const threadProposal = findProposalByThreadId(message.channel.id);
    if (!threadProposal || !isBoss) return false;

    if (firstWord === '.done') {
        markProposalDone(threadProposal.id);
        const graceMins = Math.round((cfg.postDoneGraceMs ?? (30 * 60 * 1000)) / 60000);
        await message.reply(buildDoneConfirmationText(graceMins));
        return true;
    }

    if (firstWord === '.reopen') {
        updateProposalStatus(threadProposal.id, 'open', { lastReopenedAt: Date.now() });
        await message.reply({
            content: '🔄 Đã mở lại đề xuất này (**OPEN**). Ông có thể trao đổi tiếp hoặc bấm `.spec` để xuất prompt mới!',
            components: buildProposalActionComponents(threadProposal.id, false)
        });
        return true;
    }

    if (firstWord === '.reject') {
        updateProposalStatus(threadProposal.id, 'rejected');
        await message.reply('🚫 Đã ghi nhận **REJECT**. Tui sẽ bỏ qua và không tự đề xuất lại chủ đề này.');
        return true;
    }

    if (firstWord === '.spec') {
        await message.channel.sendTyping();
        const finalPrompt = await synthesizeFinalThreadSpec(message.channel, message.author.username, threadProposal, cfg);
        updateProposalStatus(threadProposal.id, 'discussing', { copyPastePrompt: finalPrompt });
        await message.reply({
            content: `📋 **Bản Spec chốt cuối cùng (Copy-Paste ngay):**\n\`\`\`markdown\n${String(finalPrompt).slice(0, 1750)}\n\`\`\``,
            components: buildProposalActionComponents(threadProposal.id, false)
        });
        return true;
    }

    // Bỏ qua các lệnh Discord thông thường khác nếu không phải thảo luận tự nhiên
    if (content.startsWith('.') || content.startsWith('!')) return false;

    await message.channel.sendTyping();
    const threadHistory = await fetchThreadHistoryText(message.channel, 12);
    const hints = Array.isArray(threadProposal.relatedFiles) ? threadProposal.relatedFiles.join('\n') : '';
    const { repo, branch, codeContext } = await gatherCodeContextForTopic(`${threadProposal.title} ${content}`, cfg, hints);

    const rawRes = await askYue(`dev_thread_${threadProposal.id}`, message.author.username, content, null, false, {
        mode: 'dev_architect',
        repo,
        branch,
        topic: threadProposal.title,
        proposalSummary: threadProposal.analysis,
        codeContext,
        threadHistory
    });

    const parsed = parseArchitectReply(rawRes);
    const replyText = parsed?.reply || 'Tui đã ghi nhận góp ý của ông. Nếu chốt phương án rồi thì gõ `.spec` để tui xuất lại prompt mới nha!';
    updateProposalStatus(threadProposal.id, 'discussing');
    await message.reply(replyText.slice(0, 1950));
    return true;
}
