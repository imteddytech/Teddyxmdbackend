'use strict';

const axios = require('axios');

const MODEL = 'meta-llama/llama-3.1-405b-instruct';
const API_URL = 'https://openrouter.ai/api/v1/chat/completions';

module.exports = {
    name: 'openrouter',
    aliases: ['router'],
    category: 'ai',
    description: 'Chat with Llama 3.1 405B through OpenRouter',
    usage: '.openrouter <message>',

    async execute(sock, msg, args, extra) {
        const { from, reply, prefix } = extra || {};
        const chatId = from || msg?.key?.remoteJid;
        const query = Array.isArray(args) ? args.join(' ').trim() : '';

        if (!query) {
            return reply(
                `🤖 *OpenRouter AI*\n\n` +
                `Usage: ${prefix || '.'}openrouter <your message>\n` +
                `Model: Llama 3.1 405B`
            );
        }
        if (query.length > 12000) {
            return reply('❌ Your message is too long. Please keep it under 12,000 characters.');
        }

        const apiKey = process.env.OPENROUTER_API_KEY;
        if (!apiKey) {
            return reply('⚙️ OpenRouter is not configured. Set the OPENROUTER_API_KEY environment variable and try again.');
        }
        if (!chatId || typeof reply !== 'function') return;

        try {
            const response = await axios.post(API_URL, {
                model: MODEL,
                messages: [{ role: 'user', content: query }],
                max_tokens: 1024,
            }, {
                headers: {
                    Authorization: `Bearer ${apiKey}`,
                    'Content-Type': 'application/json',
                },
                timeout: 60000,
                maxContentLength: 1024 * 1024,
                maxBodyLength: 1024 * 1024,
            });

            const answer = response.data?.choices?.[0]?.message?.content;
            if (typeof answer !== 'string' || !answer.trim()) {
                return await reply('❌ OpenRouter did not return a response. Please try again later.');
            }

            await sock.sendMessage(chatId, { text: answer.trim() }, { quoted: msg });
        } catch (error) {
            const status = error.response?.status;
            console.error('[openrouter] request failed:', status || error.code || 'request error');
            const message = status === 401 || status === 403
                ? '❌ OpenRouter rejected the configured API key. Check OPENROUTER_API_KEY.'
                : '❌ Could not get a response from OpenRouter. Please try again later.';
            await reply(message);
        }
    },
};
