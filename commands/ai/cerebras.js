'use strict';

const axios = require('axios');

const API_URL = 'https://apiz.xcasper.space/api/ai/cerebras';
const MAX_QUERY_LENGTH = 2000;
const MAX_REPLY_LENGTH = 4000;

module.exports = {
    name: 'cerebras',
    aliases: ['cere', 'crb'],
    category: 'ai',
    description: 'Chat with Cerebras AI',
    usage: '.cerebras <your message>',

    async execute(sock, msg, args, extra) {
        const query = (args || []).join(' ').trim();
        if (!query) {
            const prefix = extra?.prefix || '.';
            return extra.reply(
                `🤖 *Cerebras AI*\n\n` +
                `Usage: ${prefix}cerebras <your message>\n` +
                `Example: ${prefix}cerebras Hello`
            );
        }
        if (query.length > MAX_QUERY_LENGTH) {
            return extra.reply(`Please keep your message under ${MAX_QUERY_LENGTH} characters.`);
        }

        try {
            const response = await axios.get(API_URL, {
                params: { prompt: query },
                timeout: 30000,
                maxContentLength: 1024 * 1024,
                maxBodyLength: 1024 * 1024,
            });
            const data = response?.data;
            if (data?.success !== true || typeof data.reply !== 'string' || !data.reply.trim()) {
                return extra.reply('❌ Could not get a response from Cerebras AI. Please try again later.');
            }

            const answer = data.reply.trim().slice(0, MAX_REPLY_LENGTH);
            return await sock.sendMessage(extra.from, { text: answer }, { quoted: msg });
        } catch (error) {
            console.error('[cerebras] API request failed:', error?.message || 'unknown error');
            return extra.reply('❌ Cerebras AI is temporarily unavailable. Please try again later.');
        }
    },
};
