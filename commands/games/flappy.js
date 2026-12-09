'use strict';
const fs = require('fs');
const path = require('path');
const { sendRichApp, RICH_FALLBACK } = require('../../utils/richApp');
const APP_HTML = fs.readFileSync(path.join(__dirname, 'flappy-app.html'), 'utf8');
module.exports = {
  name: 'flappy', aliases: ['flappybird', 'bird'], category: 'games',
  description: 'Play a live Flappy flying mini-app', usage: '.flappy',
  async execute(sock, msg, args, extra) {
    const chatId = extra.from || msg.key.remoteJid;
    try { await sendRichApp(sock, msg, APP_HTML, chatId); }
    catch (error) { console.error('[Flappy]', error.message); await sock.sendMessage(chatId, { text: RICH_FALLBACK('FLAPPY') }, { quoted: msg }).catch(() => {}); }
  }
};
