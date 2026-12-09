'use strict';

const axios = require('axios');

const API_URL = 'https://apiz.xcasper.space/api/ai/chatgpt4o';
const MAX_QUERY_LENGTH = 2000;
const MAX_REPLY_LENGTH = 3500;

module.exports = {
    name: 'chatgpt4o',
    aliases: ['gpt4', 'gpt4o', 'chatgpt'],
    category: 'ai',
    description: 'Ask ChatGPT-4o a question',
    usage: '.chatgpt4o <your message>',

    async execute(sock, msg, args, extra) {
        const from = extra?.from || msg.key?.remoteJid;
        const query = Array.isArray(args) ? args.join(' ').trim() : '';
        const reply = typeof extra?.reply === 'function'
            ? extra.reply
            : (text) => sock.sendMessage(from, { text }, { quoted: msg });

        if (!query) {
            return reply(
                `🤖 *ChatGPT-4o*\n\n` +
                `Usage: ${extra?.prefix || '.'}chatgpt4o <your message>\n` +
                `Example: ${extra?.prefix || '.'}chatgpt4o Hello`
            );
        }
        if (query.length > MAX_QUERY_LENGTH) {
            return reply(`Your message is too long. Please keep it under ${MAX_QUERY_LENGTH} characters.`);
        }

        try {
            if (typeof sock.sendPresenceUpdate === 'function') {
                try {
                    await sock.sendPresenceUpdate('composing', from);
                } catch (_) {
                    // Typing indicators are optional; continue with the request.
                }
            }

            const response = await axios.get(API_URL, {
                params: { prompt: query },
                timeout: 30000,
                maxContentLength: 64 * 1024,
                maxBodyLength: 64 * 1024,
            });
            const data = response?.data;
            if (data?.success !== true || typeof data.reply !== 'string' || !data.reply.trim()) {
                return reply('❌ Could not get a response from ChatGPT-4o. Please try again later.');
            }

            let answer = data.reply.trim();
            if (answer.length > MAX_REPLY_LENGTH) {
                answer = `${answer.slice(0, MAX_REPLY_LENGTH)}\n\n[Response shortened]`;
            }
            return await sock.sendMessage(from, { text: answer }, { quoted: msg });
        } catch (error) {
            console.error('[chatgpt4o] request failed:', error?.message || 'unknown error');
            return reply('❌ ChatGPT-4o is temporarily unavailable. Please try again later.');
        }
    },
};
