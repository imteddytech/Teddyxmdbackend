'use strict';
const fs = require('fs');
const path = require('path');
const { sendRichApp, RICH_FALLBACK } = require('../../utils/richApp');
const APP_HTML = fs.readFileSync(path.join(__dirname, 'bubble-app.html'), 'utf8');
module.exports = {
  name: 'bubble', aliases: ['bubbleshooter', 'shooter'], category: 'games',
  description: 'Play a live Bubble Shooter mini-app', usage: '.bubble',
  async execute(sock, msg, args, extra) {
    const chatId = extra.from || msg.key.remoteJid;
    try { await sendRichApp(sock, msg, APP_HTML, chatId); }
    catch (error) { console.error('[Bubble]', error.message); await sock.sendMessage(chatId, { text: RICH_FALLBACK('BUBBLE SHOOTER') }, { quoted: msg }).catch(() => {}); }
  }
};
