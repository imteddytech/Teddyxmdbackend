'use strict';
const fs = require('fs');
const path = require('path');
const { sendRichApp, RICH_FALLBACK } = require('../../utils/richApp');
const APP_HTML = fs.readFileSync(path.join(__dirname, 'sokoban-app.html'), 'utf8');
module.exports = {
  name: 'sokoban', aliases: ['boxpush', 'boxes'], category: 'games',
  description: 'Play a live Sokoban box-pushing mini-app', usage: '.sokoban',
  async execute(sock, msg, args, extra) {
    const chatId = extra.from || msg.key.remoteJid;
    try { await sendRichApp(sock, msg, APP_HTML, chatId); }
    catch (error) { console.error('[Sokoban]', error.message); await sock.sendMessage(chatId, { text: RICH_FALLBACK('SOKOBAN') }, { quoted: msg }).catch(() => {}); }
  }
};
