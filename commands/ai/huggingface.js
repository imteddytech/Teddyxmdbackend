'use strict';

const axios = require('axios');

const API_URL = 'https://apiz.xcasper.space/api/ai/huggingface';
const MAX_QUERY_LENGTH = 2000;
const MAX_REPLY_LENGTH = 8000;

module.exports = {
    name: 'huggingface',
    aliases: ['hf'],
    category: 'ai',
    description: 'Chat with the Hugging Face AI service',
    usage: '.huggingface <your message>',

    async execute(sock, msg, args, extra) {
        const from = extra?.from || msg?.key?.remoteJid;
        const reply = typeof extra?.reply === 'function'
            ? extra.reply
            : (text) => sock.sendMessage(from, { text }, { quoted: msg });
        const query = Array.isArray(args) ? args.join(' ').trim() : '';

        if (!query) {
            return reply(
                `🤖 *Hugging Face AI*\n\n` +
                `Usage: ${extra?.prefix || '.'}huggingface <your message>\n` +
                `Example: ${extra?.prefix || '.'}huggingface Hello`
            );
        }
        if (query.length > MAX_QUERY_LENGTH) {
            return reply(`Please keep your message to ${MAX_QUERY_LENGTH} characters or fewer.`);
        }

        if (typeof sock.sendPresenceUpdate === 'function') {
            try { await sock.sendPresenceUpdate('composing', from); } catch (_) {}
        }

        try {
            const response = await axios.get(API_URL, {
                params: { prompt: query },
                timeout: 30000,
                maxContentLength: 1024 * 1024,
                maxBodyLength: 1024 * 1024,
            });
            const answer = response?.data?.success === true && typeof response.data.reply === 'string'
                ? response.data.reply.trim()
                : '';

            if (!answer) {
                return reply('❌ The Hugging Face AI service did not return a response. Please try again later.');
            }
            return reply(answer.slice(0, MAX_REPLY_LENGTH));
        } catch (error) {
            console.error('[huggingface] request failed:', error.message || error);
            return reply('❌ Could not reach the Hugging Face AI service. Please try again later.');
        }
    },
};
