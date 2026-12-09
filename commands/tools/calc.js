'use strict';

const fs = require('fs');
const path = require('path');
const { sendRichApp, RICH_FALLBACK } = require('../../utils/richApp');

const APP_HTML = fs.readFileSync(
    path.join(__dirname, 'calculator-html.html'),
    'utf8',
);

module.exports = {
    name: 'calc',
    aliases: ['calculator', 'scientific'],
    category: 'utility',
    description: 'Open the scientific calculator in WhatsApp',
    usage: '.calc',

    async execute(sock, msg, args, extra) {
        const chatId = extra.from || msg.key.remoteJid;
        try {
            await sendRichApp(sock, msg, APP_HTML, chatId);
        } catch (error) {
            console.error('[Calc] mini-app unavailable:', error.message);
            await sock.sendMessage(
                chatId,
                { text: RICH_FALLBACK('CALCULATOR') },
                { quoted: msg },
            ).catch(() => {});
        }
    },
};
