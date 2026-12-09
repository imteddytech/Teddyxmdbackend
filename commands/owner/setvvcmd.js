'use strict';

const database = require('../../database');

const DEFAULT_COMMAND = 'vv';
const SETTING_KEY = 'viewOnceCommand';

module.exports = {
  name: 'setvvcmd',
  category: 'owner',
  ownerOnly: true,
  description: 'Set the command used to save quoted view-once media',
  usage: '.setvvcmd <name|reset>',

  async execute(sock, msg, args = [], extra = {}) {
    if (!extra.isOwner) return extra.reply(database.MESSAGES.ownerOnly);

    const raw = String(args[0] || '').toLowerCase().replace(/^\./, '');
    const current = String(database.getBotSetting(SETTING_KEY) || DEFAULT_COMMAND).toLowerCase();

    if (!raw) {
      return extra.reply(
        `*VIEW-ONCE SAVER COMMAND*\n\nCurrently: .${current}\n\n` +
        'Change it: `.setvvcmd <name>`\nReset to default: `.setvvcmd reset`\n\n' +
        'Example: `.setvvcmd save` → reply to view-once media with `.save`.'
      );
    }

    if (raw === 'reset' || raw === 'default') {
      database.setBotSetting(SETTING_KEY, DEFAULT_COMMAND);
      return extra.reply('✅ View-once saver command reset to *.vv*.');
    }

    if (!/^[a-z][a-z0-9]{0,24}$/.test(raw)) {
      return extra.reply(
        'ℹ️ *Usage:* `.setvvcmd <name>`\n' +
        'Name must start with a letter and contain only letters/numbers (max 25 characters).'
      );
    }

    const occupied = extra.commands?.get(raw);
    if (occupied && occupied.name !== 'viewonce') {
      return extra.reply(`❌ The command ".${raw}" already belongs to *${occupied.name}*. Choose another name.`);
    }

    database.setBotSetting(SETTING_KEY, raw);
    return extra.reply(
      `✅ View-once saver command is now *.${raw}*.\n\n` +
      `Reply to a view-once message with .${raw} to save it. ` +
      'The built-in `.vv`, `.vo`, `.viewonce`, and `.rvo` aliases remain available.'
    );
  },
};
