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
  name: 'setgitmedialink',
  aliases: ['setgithublink', 'setgitlink', 'setgithub'],
  category: 'owner',
  description: 'Set the global GitHub link shown in menus and settings',
  usage: '.setgitmedialink <https://github.com/owner/repository>',
  ownerOnly: true,

  async execute(sock, msg, args, extra) {
    const prefix = database.getBotSetting('prefix') || '.';
    const value = args.join(' ').trim();
    if (!value) {
      return extra.reply(`Usage: *${prefix}setgitmedialink <link>*\nExample: *${prefix}setgitmedialink https://github.com/owner/repository*`);
    }
    const link = validUrl(value);
    if (!link) return extra.reply('❌ Please provide a valid http:// or https:// link.');

    database.setBotSetting('socialGithub', link);
    return extra.reply(`✅ Global GitHub link updated:\n${link}`);
  },
};
