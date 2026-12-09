'use strict';

const database = require('../../database');

const USAGE = 'Usage: `.footer <text>` or `.footer reset`\nUse `${botname}` to insert the current bot name.';

module.exports = {
  name: 'footer',
  aliases: [],
  category: 'owner',
  ownerOnly: true,
  description: 'Set or reset the common message footer',
  usage: USAGE,

  async execute(_sock, _msg, args = [], extra = {}) {
    if (!extra.isOwner) return extra.reply(database.MESSAGES.ownerOnly);

    const input = Array.isArray(args) ? args.join(' ').trim() : String(args || '').trim();
    try {
      if (!input) {
        return extra.reply(`Current footer: ${database.getCommonFooter()}\n\n${USAGE}`);
      }

      if (input.toLowerCase() === 'reset') {
        const footer = database.resetCommonFooter();
        return extra.reply(`✅ Footer reset to default:\n${footer}`);
      }

      const footer = database.setCommonFooter(input);
      return extra.reply(`✅ Footer text set:\n${footer}`);
    } catch (error) {
      console.error('[footer] Could not save footer settings:', error.message || error);
      return extra.reply(`❌ Could not save the footer setting: ${error.message || 'unknown error'}`);
    }
  },
};
