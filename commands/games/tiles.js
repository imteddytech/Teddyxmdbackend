'use strict';
const fs = require('fs');
const path = require('path');
const { sendRichApp, RICH_FALLBACK } = require('../../utils/richApp');
const APP_HTML = fs.readFileSync(path.join(__dirname, 'tiles-app.html'), 'utf8');
module.exports = {
  name: 'tiles', aliases: ['2048', 'tilegame'], category: 'games',
  description: 'Play a live sliding tiles puzzle', usage: '.tiles',
  async execute(sock, msg, args, extra) {
    const chatId = extra.from || msg.key.remoteJid;
    try { await sendRichApp(sock, msg, APP_HTML, chatId); }
    catch (error) { console.error('[Tiles]', error.message); await sock.sendMessage(chatId, { text: RICH_FALLBACK('TILES') }, { quoted: msg }).catch(() => {}); }
  }
};
