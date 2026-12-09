'use strict';

const axios = require('axios');

const API_URL = 'https://apiz.xcasper.space/api/ai/grok';
const MAX_QUERY_LENGTH = 2000;
const MAX_REPLY_LENGTH = 6000;

module.exports = {
    name: 'grok',
    aliases: [],
    category: 'ai',
    description: 'Ask Grok a question',
    usage: '.grok <your message>',

    async execute(sock, msg, args, extra) {
        const query = (Array.isArray(args) ? args : []).join(' ').trim();
        if (!query) {
            return extra.reply(
                `🤖 *Grok AI Chat*\n\n` +
                `Usage: ${extra.prefix || '.'}grok <your message>\n` +
                `Example: ${extra.prefix || '.'}grok Hello`
            );
        }
        if (query.length > MAX_QUERY_LENGTH) {
            return extra.reply(`Please keep your question under ${MAX_QUERY_LENGTH} characters.`);
        }

        const chatId = extra.from || msg.key?.remoteJid;
        try {
            if (chatId && typeof sock.sendPresenceUpdate === 'function') {
                await sock.sendPresenceUpdate('composing', chatId).catch(() => {});
            }
            const response = await axios.get(API_URL, {
                params: { query },
                timeout: 30000,
                maxContentLength: 1024 * 1024,
                maxBodyLength: 1024 * 1024,
            });
            const reply = response.data?.success === true && typeof response.data.reply === 'string'
                ? response.data.reply.trim()
                : '';
            if (!reply) {
                return await extra.reply('❌ Grok could not provide a response right now. Please try again later.');
            }
            const safeReply = reply.length > MAX_REPLY_LENGTH
                ? `${reply.slice(0, MAX_REPLY_LENGTH)}…`
                : reply;
            return await sock.sendMessage(chatId, { text: safeReply }, { quoted: msg });
        } catch (error) {
            console.error('[grok] request failed:', error.message || 'unknown error');
            return await extra.reply('❌ Grok is temporarily unavailable. Please try again later.');
        }
    },
};
