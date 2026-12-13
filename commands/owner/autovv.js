'use strict';

const database = require('../../database');
const {
  getDeliveryMode,
  setDeliveryMode,
  getAutoViewOnceEnabled,
  setAutoViewOnceEnabled,
} = require('../../utils/viewOnce/viewOnceSettings');

const USAGE = 'Usage: `.autovv <on|off|private|public>`';

module.exports = {
  name: 'autovv',
  aliases: ['antivv', 'antiviewonce', 'antivo'],
  category: 'owner',
  ownerOnly: true,
  description: 'Automatically send detected view-once media to the connected account chat or the source chat',
  usage: USAGE,

  async execute(_sock, _msg, args = [], extra = {}) {
    if (!extra.isOwner) return extra.reply(database.MESSAGES.ownerOnly);

    const action = String(args[0] || '').trim().toLowerCase();
    try {
      if (action === 'on') {
        setAutoViewOnceEnabled(true);
        return extra.reply(`✅ Auto view-once is *ON* (delivery: *${getDeliveryMode()}*).`);
      }

      if (action === 'off') {
        setAutoViewOnceEnabled(false);
        return extra.reply('✅ Auto view-once is *OFF*.');
      }

      if (action === 'private' || action === 'public') {
        setDeliveryMode(action);
        setAutoViewOnceEnabled(true);
        const destination = action === 'private' ? "your own chat (the connected account)" : 'the same chat';
        return extra.reply(`✅ Auto view-once is *ON*; detected media will be sent to ${destination}.`);
      }

      if (!action) {
        const enabled = getAutoViewOnceEnabled();
        return extra.reply(
          `Auto view-once: *${enabled ? 'ON' : 'OFF'}* (delivery: *${getDeliveryMode()}*).\n${USAGE}`
        );
      }

      return extra.reply(USAGE);
    } catch (error) {
      console.error('[autovv] Could not save settings:', error.message || error);
      return extra.reply('❌ Could not save the auto view-once setting.');
    }
  },
};
