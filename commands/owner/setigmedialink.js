'use strict';

const database = require('../../database');

function validUrl(value) {
  try {
    const url = new URL(String(value));
    return ['http:', 'https:'].includes(url.protocol) ? url.toString() : null;
  } catch (_) {
    return null;
  }
}

module.exports = {
  name: 'setigmedialink',
  aliases: ['setinstagramlink', 'setiglink', 'setinstagram'],
  category: 'owner',
  description: 'Set the global Instagram link shown in menus and settings',
  usage: '.setigmedialink <https://instagram.com/your_account>',
  ownerOnly: true,

  async execute(sock, msg, args, extra) {
    const prefix = database.getBotSetting('prefix') || '.';
    const value = args.join(' ').trim();
    if (!value) {
      return extra.reply(`Usage: *${prefix}setigmedialink <link>*\nExample: *${prefix}setigmedialink https://instagram.com/your_account*`);
    }
    const link = validUrl(value);
    if (!link) return extra.reply('❌ Please provide a valid http:// or https:// link.');

    database.setBotSetting('socialInstagram', link);
    return extra.reply(`✅ Global Instagram link updated:\n${link}`);
  },
};
