'use strict';

const database = require('../../database');
const { normalizeMessageContent } = require('@whiskeysockets/baileys');

const processedMessages = new Map();
const CLEANUP_MS = 10 * 60 * 1000;

// Message must be exactly one link starting with http:// or https://.
const BARE_LINK_REGEX = /^https?:\/\/[^\s<>'"`]+$/i;

function getMode() {
  const storedMode = String(database.getBotSetting('autoMediaDownloadMode') || '').trim().toLowerCase();
  const legacyEnabled = database.getBotSetting('autoMediaDownload') === true ||
    /^(1|true|yes|on)$/i.test(String(database.getBotSetting('autoMediaDownload') || '').trim());
  if (['on', 'pm', 'groups'].includes(storedMode)) return storedMode;
  if (storedMode === 'off' && !legacyEnabled) return 'off';
  return legacyEnabled ? 'on' : 'off';
}

function modeAllowsChat(mode, isGroup) {
  return mode === 'on' || (mode === 'pm' && !isGroup) || (mode === 'groups' && isGroup);
}

function unwrapMessage(message) {
  return normalizeMessageContent(message) || message || {};
}

function extractBareLink(text) {
  const trimmed = String(text || '').trim().replace(/[.,!?;:)}\]]+$/g, '');
  if (!BARE_LINK_REGEX.test(trimmed)) return null;
  return trimmed;
}

function classifyUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch (_) {
    return null;
  }

  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  const path = url.pathname.toLowerCase();

  if (host === 'tiktok.com' || host === 'vm.tiktok.com' || host === 'vt.tiktok.com' || host === 'm.tiktok.com') {
    return 'tiktok';
  }
  if ((host === 'instagram.com' || host === 'instagr.am') && /\/(reel|reels|tv|p)\//i.test(path)) {
    return 'instagram';
  }
  if (host === 'fb.watch' || host === 'fb.com' || host === 'facebook.com' || host === 'm.facebook.com' || host === 'web.facebook.com') {
    if (/\/(watch|reel|reels|videos?|share)\//i.test(path) || host === 'fb.watch') return 'facebook';
  }
  return null;
}

function textFromMessage(msg) {
  const message = unwrapMessage(msg?.message);
  return message.conversation ||
    message.extendedTextMessage?.text ||
    message.imageMessage?.caption ||
    message.videoMessage?.caption ||
    message.documentMessage?.caption || '';
}

function getCommand(kind) {
  if (kind === 'tiktok') return require('../media/tiktok');
  if (kind === 'instagram') return require('../media/instagram');
  if (kind === 'facebook') return require('../media/facebook');
  return null;
}

async function handleAutoMedia(sock, msg, extra = {}) {
  const mode = getMode();
  if (!modeAllowsChat(mode, Boolean(extra.isGroup))) return false;
  if (!msg?.key?.id || msg.key.remoteJid === 'status@broadcast') return false;

  // Only bare links: the whole message must be a single http(s) URL
  const link = extractBareLink(textFromMessage(msg));
  if (!link) return false;

  const kind = classifyUrl(link);
  if (!kind) return false; // unsupported link: ignore silently
  const match = { url: link, kind };

  const messageId = String(msg.key.id);
  if (processedMessages.has(messageId)) return true;
  processedMessages.set(messageId, Date.now());
  setTimeout(() => processedMessages.delete(messageId), CLEANUP_MS).unref?.();

  const chatId = extra.from || msg.key.remoteJid;
  const command = getCommand(match.kind);
  if (!command?.execute) return false;

  const clearReaction = () =>
    sock.sendMessage(chatId, { react: { text: '', key: msg.key } }).catch(() => {});

  let mediaSent = false;
  const autoSock = new Proxy(sock, {
    get(target, property) {
      if (property !== 'sendMessage') {
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }

      return async (jid, content, options) => {
        // Automatic downloads should only speak by sending the requested media.
        // Downloader commands use many different error strings, so suppress all
        // text-only replies here instead of trying to recognize each wording.
        const hasMedia = ['image', 'video', 'audio', 'document', 'sticker']
          .some(type => content?.[type] != null);
        if (content?.text && !hasMedia) return;

        // Do not leave a failure reaction on the original link when it cannot be
        // downloaded. The loading reaction is cleared below if no media was sent.
        if (content?.react && ['❌', '⚠️', '🚫'].includes(content.react.text)) return;

        const result = await target.sendMessage(jid, content, options);
        if (hasMedia) mediaSent = true;
        return result;
      };
    },
  });

  try {
    await sock.sendMessage(chatId, { react: { text: '📥', key: msg.key } }).catch(() => {});
    await command.execute(autoSock, msg, [match.url], {
      ...extra,
      from: chatId,
      reply: () => Promise.resolve(),
      react: (emoji) => autoSock.sendMessage(chatId, { react: { text: emoji, key: msg.key } }),
    });
  } catch (error) {
    // Fail silently: log only, no message to the chat
    console.error(`[AutoMedia] ${match.kind}:`, error.message || error);
  } finally {
    if (!mediaSent) await clearReaction();
  }
  return true;
}

async function execute(sock, msg, args = [], extra = {}) {
  if (!extra.isOwner && !extra.isSudo && !msg.key?.fromMe) {
    return extra.reply('❌ Owner only command.');
  }

  const action = String(args[0] || '').toLowerCase();
  const prefix = extra.prefix || database.getBotSetting('prefix') || '.';
  const mode = getMode();

  if (!action || ['status', 'info'].includes(action)) {
    return extra.reply(
      `📥 *AUTO MEDIA DOWNLOAD*\n\n` +
      `Status: ${mode === 'off' ? '❌ OFF' : `✅ ${mode.toUpperCase()}`}\n` +
      `Supported: TikTok, Instagram Reels, Facebook videos\n` +
      `Mode: bare links only (message must be just the http/https link)\n\n` +
      `Use *${prefix}autodownload on|pm|groups|off*`
    );
  }

  if (['on', 'enable', 'enabled'].includes(action)) {
    database.setBotSetting('autoMediaDownloadMode', 'on');
    database.setBotSetting('autoMediaDownload', true);
    return extra.reply('✅ Automatic social-media video downloads are now ON for private chats and groups.');
  }

  if (['pm', 'private', 'privates', 'dm', 'dms'].includes(action)) {
    database.setBotSetting('autoMediaDownloadMode', 'pm');
    database.setBotSetting('autoMediaDownload', true);
    return extra.reply('✅ Automatic social-media video downloads are now enabled for private chats only.');
  }

  if (['groups', 'group'].includes(action)) {
    database.setBotSetting('autoMediaDownloadMode', 'groups');
    database.setBotSetting('autoMediaDownload', true);
    return extra.reply('✅ Automatic social-media video downloads are now enabled for groups only.');
  }

  if (['off', 'disable', 'disabled'].includes(action)) {
    database.setBotSetting('autoMediaDownloadMode', 'off');
    database.setBotSetting('autoMediaDownload', false);
    return extra.reply('❌ Automatic social-media video downloads are now OFF.');
  }

  return extra.reply(`Usage: *${prefix}autodownload on|pm|groups|off|status*`);
}

module.exports = {
  name: 'automedia',
  aliases: ['autodownload', 'autodl', 'autodlm', 'automediadl', 'autodlmedia', 'autosocialdl'],
  category: 'owner',
  description: 'Automatically download bare supported social-media video links',
  usage: '.autodownload on|pm|groups|off|status',
  ownerOnly: true,
  execute,
  handleAutoMedia,
};
