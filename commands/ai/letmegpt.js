'use strict';

const axios = require('axios');

const API_URL = 'https://apiz.xcasper.space/api/ai/letmegpt';
const MAX_PROMPT_LENGTH = 2000;
const MAX_RESPONSE_BYTES = 512 * 1024;

module.exports = {
    name: 'letmegpt',
    aliases: ['letme', 'lmg'],
    category: 'ai',
    description: 'Chat with LetMeGPT AI',
    usage: '.letmegpt <your message>',

    async execute(sock, msg, args, extra) {
        const { from, prefix = '.', reply } = extra;
        const chatId = from || msg.key?.remoteJid;
        const query = (args || []).join(' ').trim();

        if (!query) {
            return reply(
                `🤖 *LETMEGPT AI*\n\n` +
                `Usage: ${prefix}letmegpt <your message>\n` +
                `Example: ${prefix}letmegpt Hello`
            );
        }
        if (query.length > MAX_PROMPT_LENGTH) {
            return reply(`Please keep your message under ${MAX_PROMPT_LENGTH} characters.`);
        }

        try {
            await sock.sendPresenceUpdate('composing', chatId).catch(() => {});
            const response = await axios.get(API_URL, {
                params: { prompt: query },
                timeout: 30000,
                maxContentLength: MAX_RESPONSE_BYTES,
                maxBodyLength: MAX_RESPONSE_BYTES,
            });

            const data = response?.data;
            const answer = typeof data?.reply === 'string' ? data.reply.trim() : '';
            if (!data?.success || !answer) {
                return await reply('❌ LetMeGPT could not provide a response. Please try again later.');
            }

            return await sock.sendMessage(chatId, { text: answer.slice(0, 12000) }, { quoted: msg });
        } catch (error) {
            console.error('[letmegpt] request failed:', error.message);
            return await reply('❌ LetMeGPT is temporarily unavailable. Please try again later.');
        }
    },
};
