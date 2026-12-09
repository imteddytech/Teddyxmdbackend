'use strict';

const { loadSettings, saveSettings } = require('../../database');

function singleEmoji(value) {
  const input = String(value || '').trim();
  if (!input || /\s/u.test(input)) return false;
  const graphemes = typeof Intl.Segmenter === 'function'
    ? Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(input))
    : Array.from(input);
  return graphemes.length === 1 && /\p{Extended_Pictographic}/u.test(input);
}

module.exports = {
  name: 'autogroupstatusemoji',
  category: 'owner',
  description: 'Set the emoji used for reactions to group-member statuses',
  usage: '.autogroupstatusemoji set <emoji>',
  ownerOnly: true,

  async execute(sock, msg, args = [], extra = {}) {
    try {
      const settings = loadSettings();
      const action = String(args[0] || '').toLowerCase();
      if (!action || action === 'get' || action === 'status') {
        return extra.reply(`🩵 Group-member status reaction emoji: *${settings.groupEmoji || '🩵'}*\nSet it with: .autogroupstatusemoji set 🩵`);
      }

      const emoji = (action === 'set' ? args.slice(1) : args).join('').trim();
      if (!singleEmoji(emoji)) {
        return extra.reply('Usage: .autogroupstatusemoji set <single emoji>');
      }

      settings.groupEmoji = emoji;
      saveSettings(settings);
      return extra.reply(`✅ Group-member status reaction emoji set to *${emoji}*`);
    } catch (error) {
      return extra.reply(`Could not update group status emoji: ${error.message}`);
    }
  },
};
