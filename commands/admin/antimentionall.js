'use strict';

const database = require('../../database');

module.exports = {
  name: 'antimentionall',
  aliases: ['antimassmention', 'antiallmention', 'noallmention'],
  category: 'admin',
  description: 'Toggle the target bot’s existing mass-mention protection for this group',
  usage: '.antimentionall <on|off>',
  groupOnly: true,
  adminOnly: true,
  botAdminNeeded: true,

  async execute(sock, msg, args, extra = {}) {
    const { from, isGroup, isAdmin, isOwner, isBotAdmin, reply, react } = extra;
    if (!isGroup) return reply('❌ This command only works in groups.');
    if (!isAdmin && !isOwner) return reply('❌ You must be a group admin to use this command.');
    if (!isBotAdmin) return reply('❌ The bot must be an admin in this group.');

    try {
      const settings = database.getGroupSettings(from) || {};
      const option = String(args?.[0] || '').trim().toLowerCase();
      const action = String(settings.antitagAction || 'delete').toLowerCase();

      if (!option) {
        const status = settings.antitag === true ? 'ON ✅' : 'OFF ❌';
        return reply(
          `🛡️ *Anti-Mass-Mention*\n\n` +
          `Current: *${status}*\n` +
          `Existing anti-tag action: *${action}*\n\n` +
          `*Usage:*\n` +
          `• ${extra.prefix || '.'}antimentionall on — enable this bot's mass-mention protection\n` +
          `• ${extra.prefix || '.'}antimentionall off — disable it\n\n` +
          `_Uses the target bot's existing antitag enforcement rules and threshold._`
        );
      }

      let enabled;
      if (['on', 'true', 'warn'].includes(option)) {
        enabled = true;
      } else if (['off', 'false'].includes(option)) {
        enabled = false;
      } else {
        return reply('❌ Invalid option. Use: on or off');
      }

      database.updateGroupSettings(from, { antitag: enabled });
      if (typeof react === 'function') {
        try { await react('✅'); } catch (_) {}
      }
      return reply(
        enabled
          ? `✅ Anti-mass-mention protection is *ENABLED* using the target bot's existing antitag rules (action: *${action}*).`
          : '❌ Anti-mass-mention protection is *DISABLED*.'
      );
    } catch (error) {
      if (typeof react === 'function') {
        try { await react('❌'); } catch (_) {}
      }
      return reply('❌ Failed to update the group setting.');
    }
  }
};
