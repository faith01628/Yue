import { isFeatureOn } from '../../shared/config/botConfig.js';
import { isFeatureEnabled } from '../../shared/config/featureToggles.js';
import { askYue, askYueWithVision, extractMediaFromMessage } from '../../../services/aiService.js';
import { checkAntiSpam } from '../../../services/antiSpamService.js';
import { memoryProvider } from '../../../brain/MemoryProvider.js';
import { handleNaturalLanguageMapRequest } from '../../../commands/osu/recommendMapCommand.js';
import { checkAbusiveContent } from '../../../moderation/index.js';
import { buildInGameContextForDiscord } from '../../../services/osuBridge/index.js';
import {
    loadDmUserMemory,
    appendDmHistory,
    getDmFormattedHistory,
    getDmMemoriesForContext
} from '../../../services/discordDm/dmMemoryStore.js';

/**
 * Xử lý trò chuyện tự nhiên qua tin nhắn riêng (Discord DM)
 * Lưu lịch sử và ký ức tách biệt từng người vào data/dmMemories/<discordId>.json
 */
export async function handleDmChatMessage(client, message) {
    if (!message || message.guild || message.author?.bot) return;

    if (!isFeatureEnabled('dmChat')) {
        return await message.reply('🔴 Tính năng **Chat DM riêng với Yue** tạm thời đang TẮT!');
    }

    const userId = message.author.id;
    const displayName = message.author.globalName || message.author.username || 'User';

    if (memoryProvider.isBlacklisted(userId)) {
        console.log(`⛔ [Yue DM] Bỏ qua tin nhắn từ User bị Blacklist: ${displayName} (${userId})`);
        return;
    }

    const userPrompt = (message.content || '').trim();
    const mediaData = await extractMediaFromMessage(message);
    const isImage = Boolean(mediaData);

    if (!userPrompt && !isImage) {
        return await message.reply('Nhắn gì đi chứ gửi tin nhắn trống không vậy ông ơi 🙄');
    }

    if (userPrompt) {
        const abuseCheck = checkAbusiveContent(userPrompt);
        if (abuseCheck.flagged) {
            return await message.reply('Xin lỗi, tui xin phép từ chối trả lời các nội dung mang tính thô tục hoặc xúc phạm cá nhân nha.');
        }
    }

    try {
        if (isFeatureOn('discord', 'antiSpam')) {
            const spamCheck = checkAntiSpam(userId, displayName, userPrompt || '[Media]');
            if (spamCheck.isSpam) {
                if (spamCheck.replyMessage) {
                    await message.reply(spamCheck.replyMessage);
                }
                return;
            }
        }

        await message.channel.sendTyping();

        // Lấy lịch sử TRƯỚC khi lưu tin nhắn mới để tránh lặp tin hiện tại vào history của Gemini
        const dmHistory = getDmFormattedHistory(userId, 20);
        const dmData = loadDmUserMemory(userId, displayName);
        const inGameContext = await buildInGameContextForDiscord(userId, userPrompt).catch(() => '');
        appendDmHistory(userId, displayName, 'user', userPrompt || '[Đã gửi ảnh/GIF]');

        const runtimeContext = {
            isDmChat: true,
            dmHistory,
            inGameContext: inGameContext || '',
            topicSummary: dmData.topicSummary || '',
            user: {
                discordId: userId,
                currentDisplayName: displayName,
                affection: memoryProvider.getAffection(userId),
                importantMemories: getDmMemoriesForContext(userId, 15)
            }
        };

        if (!isImage && isFeatureOn('discord', 'naturalLanguageMapRec')) {
            const handledAsMapReq = await handleNaturalLanguageMapRequest(message, userPrompt, runtimeContext);
            if (handledAsMapReq) {
                appendDmHistory(userId, displayName, 'model', '[Đã gợi ý beatmap osu! theo yêu cầu]');
                return;
            }
        }

        let aiResponse = '';
        if (isImage && isFeatureOn('discord', 'aiVision')) {
            aiResponse = await askYueWithVision(
                userId,
                displayName,
                userPrompt,
                mediaData.url,
                mediaData.mimeType,
                false,
                runtimeContext
            );
        } else {
            aiResponse = await askYue(
                userId,
                displayName,
                userPrompt,
                message,
                false,
                null,
                runtimeContext
            );
        }

        appendDmHistory(userId, displayName, 'model', aiResponse);
        const replySuffix = process.env.BOT_REPLY_SUFFIX ? ` ${process.env.BOT_REPLY_SUFFIX.trim()}` : '';
        await message.reply(`${aiResponse}${replySuffix}`);
    } catch (error) {
        console.error('❌ [Yue DM Error]:', error);
        await message.reply('Huhu, đầu tui đang bị quá tải rồi... 💥');
    }
}
