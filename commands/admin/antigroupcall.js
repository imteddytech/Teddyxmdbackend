'use strict';

const database = require('../../database');

const ACTIONS = new Set(['kick', 'warn', 'decline']);

module.exports = {
  name: 'antigroupcall',
  aliases: ['agcall', 'groupcall'],
  category: 'admin',
  description: 'Protect this group from WhatsApp group calls',
  usage: '.antigroupcall kick | warn | decline | on | off',
  groupOnly: true,
  adminOnly: true,

  async execute(sock, msg, args, extra) {
    const option = String(args?.[0] || '').trim().toLowerCase();
    const settings = database.getGroupSettings(extra.from);

    if (!option || option === 'status') {
      return extra.reply(
        `📵 *Anti-Group-Call: ${settings.antigroupcall ? 'ON' : 'OFF'}*\n` +
        `Action: *${settings.antigroupcallAction || 'decline'}*\n\n` +
        'Usage: `.antigroupcall kick | warn | decline | on | off`'
      );
    }

    if (option === 'off') {
      database.updateGroupSettings(extra.from, { antigroupcall: false });
      return extra.reply('✅ Anti-group-call protection is now *OFF*.');
    }

    const action = option === 'on' ? 'decline' : option;
    if (!ACTIONS.has(action)) {
      return extra.reply('⚠️ Choose: `kick`, `warn`, `decline`, `on`, or `off`.');
    }

    database.updateGroupSettings(extra.from, {
      antigroupcall: true,
      antigroupcallAction: action,
    });

    const labels = {
      kick: 'decline the call and remove the caller',
      warn: 'decline the call and warn the caller',
      decline: 'decline the call only',
    };
    return extra.reply(`✅ Anti-group-call protection is *ON*.\nAction: *${action}* — will ${labels[action]}.`);
  },
};
