'use strict';

const { getDeliveryMode, setDeliveryMode } = require('../../utils/viewOnce/viewOnceSettings');
const { revealViewOnce } = require('../../utils/viewOnce/viewOnce');
const database = require('../../database');

function describeMode(mode) {
  return mode === 'public'
    ? 'the chat where the sticker/emoji trigger was used'
    : "the command owner's private chat";
}

module.exports = {
  name: 'viewonce',
  aliases: ['vieonce', 'vv', 'vo', 'rvo'],
  category: 'owner',
  ownerOnly: true,
  description: 'Reveal quoted view-once media or set trigger delivery mode',
  usage: '.vv (reply to view-once media) | .viewonce set <private|public>',

  async execute(sock, msg, args, extra = {}) {
    if (!extra.isOwner) return extra.reply(database.MESSAGES.ownerOnly);
    const action = String(args?.[0] || '').toLowerCase();
    if (action === 'set') {
      const mode = String(args?.[1] || '').toLowerCase();
      if (!['private', 'public'].includes(mode)) {
        return extra.reply('Choose a delivery mode: `.viewonce set private` or `.viewonce set public`.');
      }

      try {
        setDeliveryMode(mode);
        return extra.reply(`✅ View-once trigger delivery set to *${mode}* (${describeMode(mode)}).`);
      } catch (error) {
        console.error('[viewonce settings] failed to save delivery mode:', error.message || error);
        return extra.reply('❌ Could not save the view-once delivery setting.');
      }
    }

    if (action) {
      return extra.reply('Usage: `.vv`, `.vo`, or `.rvo` replying to view-once media, or `.viewonce set <private|public>`.');
    }

    const result = await revealViewOnce(sock, msg, {
      from: extra.from,
      ownerJid: extra.ownerJid || extra.sender,
    });
    if (result?.status === 'delivered') return;
    if (result?.status === 'failed') {
      return extra.reply(
        `❌ Could not download the view-once media${result.error ? `: ${result.error}` : '.'}\n` +
        'Reply to the original message before opening it on another device; the bot must have received it while online.'
      );
    }
    if (result?.status === 'not-view-once') {
      return extra.reply('Reply to a view-once image, video, or audio message with `.vv`, `.vo`, or `.rvo`.');
    }

    const commandName = String(extra.command || '').toLowerCase();
    const configuredCommand = String(database.getBotSetting('viewOnceCommand') || 'vv').toLowerCase();
    if (['vv', 'vo', 'rvo'].includes(commandName) || commandName === configuredCommand) {
      return extra.reply('Reply to a view-once image, video, or audio message with `.vv`, `.vo`, or `.rvo`.');
    }

    const mode = getDeliveryMode();
    return extra.reply(
      `View-once trigger delivery: *${mode}* (${describeMode(mode)}).\n` +
      'Set it with `.viewonce set private` or `.viewonce set public`. Reply to view-once media and use `.viewonce` to reveal it.'
    );
  },
};
