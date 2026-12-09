'use strict';

const database = require('../../database');
const { downloadContentFromMessage } = require('@whiskeysockets/baileys');
const { resolveQuoted } = require('../../utils/media/quotedMedia');

const USAGE =
  'Use `.cstatus <channel JID/link> <text...>` to post text directly, or reply to text/media and use `.cstatus [channel JID/link] [caption]`.\n' +
  'If no channel is provided, the command uses the channel configured with `.setnewsletter`.\n' +
  'Example: `.cstatus 120363123456789012@newsletter Hello from the bot!`';

function unwrapMessage(message) {
  let current = message;
  for (let i = 0; i < 8 && current; i++) {
    const next =
      current.ephemeralMessage?.message ||
      current.viewOnceMessage?.message ||
      current.viewOnceMessageV2?.message ||
      current.documentWithCaptionMessage?.message;
    if (!next) break;
    current = next;
  }
  return current || {};
}

function readText(message) {
  return String(message?.conversation || message?.extendedTextMessage?.text || '').trim();
}

function splitTargetAndCaption(args) {
  const words = (Array.isArray(args) ? args : []).map(value => String(value || '').trim()).filter(Boolean);
  if (!words.length) return { target: '', caption: '' };

  const first = words[0].replace(/^<([^>]+)>$/, '$1');
  const isChannelTarget = /@newsletter$/i.test(first) || /(?:https?:\/\/)?(?:www\.)?whatsapp\.com\/channel\//i.test(first);
  if (!isChannelTarget) return { target: '', caption: words.join(' ') };
  return { target: first, caption: words.slice(1).join(' ') };
}

async function resolveChannelJid(sock, input, currentChat) {
  const value = String(input || '').trim();
  if (!value && String(currentChat || '').endsWith('@newsletter')) return currentChat;
  if (!value) return String(database.getBotSetting('newsletterJid') || '').trim();
  if (/^[^\s@]+@newsletter$/i.test(value)) return value;

  const match = value.match(/(?:https?:\/\/)?(?:www\.)?whatsapp\.com\/channel\/([A-Za-z0-9_-]+)/i);
  if (!match) return '';
  if (typeof sock.newsletterMetadata !== 'function') {
    throw new Error('This Baileys version cannot resolve channel links. Pass a channel JID ending in @newsletter instead.');
  }
  const metadata = await sock.newsletterMetadata('invite', match[1]);
  return String(metadata?.id || '');
}

async function collectMedia(media, downloadType) {
  const stream = await downloadContentFromMessage(media, downloadType);
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    const part = Buffer.from(chunk);
    size += part.length;
    if (size > 64 * 1024 * 1024) throw new Error('Quoted media exceeds the 64 MB channel-status limit.');
    chunks.push(part);
  }
  if (!size) throw new Error('The quoted media downloaded as an empty file.');
  return Buffer.concat(chunks, size);
}

function mergeCaption(original, additional) {
  const left = String(original || '').trim();
  const right = String(additional || '').trim();
  if (!left) return right;
  if (!right || left === right) return left;
  return `${left}\n${right}`;
}

function getMedia(message) {
  if (message.imageMessage) return { message: message.imageMessage, type: 'image', contentKey: 'image' };
  if (message.videoMessage) return { message: message.videoMessage, type: 'video', contentKey: 'video' };
  if (message.audioMessage) return { message: message.audioMessage, type: 'audio', contentKey: 'audio' };
  if (message.stickerMessage) return { message: message.stickerMessage, type: 'sticker', contentKey: 'image', mimetype: 'image/webp' };

  const document = message.documentMessage;
  if (document && /^image\//i.test(document.mimetype || '')) {
    return { message: document, type: 'document', contentKey: 'image', mimetype: document.mimetype };
  }
  if (document && /^video\//i.test(document.mimetype || '')) {
    return { message: document, type: 'document', contentKey: 'video', mimetype: document.mimetype };
  }
  return null;
}

module.exports = {
  name: 'channelstatus',
  aliases: ['chstatus', 'cstatus', 'postchannelstatus'],
  category: 'owner',
  description: 'Post replied-to text or media as a WhatsApp channel status',
  usage: USAGE,
  ownerOnly: true,
  adminOnly: false,
  groupOnly: false,
  async execute(sock, msg, args = [], extra = {}) {
    const from = extra.from || msg.key?.remoteJid || '';
    try {
      const resolved = resolveQuoted(msg);
      if (typeof sock.sendChannelStatus !== 'function') {
        return extra.reply(
          '❌ `sendChannelStatus` is not available in the active Baileys package. The published `junexbaileys@1.0.6` does not include this method; install a JuneX-Baileys build that exposes it, then restart the bot.'
        );
      }

      const { target: channelInput, caption: extraCaption } = splitTargetAndCaption(args);
      const channelJid = await resolveChannelJid(sock, channelInput, from);
      if (!/^[^\s@]+@newsletter$/i.test(channelJid)) {
        return extra.reply(
          `❌ No valid channel JID was found. Configure one with ".setnewsletter <channel JID>" or provide a channel JID/link.\n\n${USAGE}`
        );
      }

      const quoted = resolved ? unwrapMessage(resolved.quotedMessage) : null;
      const media = quoted ? getMedia(quoted) : null;
      let content;
      if (media) {
        const data = await collectMedia(media.message, media.type);
        const caption = mergeCaption(media.message.caption || readText(quoted), extraCaption);
        content = {
          [media.contentKey]: data,
          mimetype: media.mimetype || media.message.mimetype,
        };
        if (caption) content.caption = caption;
        if (media.type === 'audio') content.ptt = !!media.message.ptt;
      } else {
        const text = mergeCaption(quoted ? readText(quoted) : '', extraCaption);
        if (!text) {
          return extra.reply(
            `❌ Provide text after the channel JID, or reply to supported text/media and optionally add a caption.\n\n${USAGE}`
          );
        }
        content = { text };
      }

      await sock.sendChannelStatus(channelJid, content);
      return extra.reply(`✅ Posted as a channel status to ${channelJid}.`);
    } catch (error) {
      console.error('[channelstatus] post failed:', error);
      return extra.reply(`❌ Channel status failed: ${error.message || error}`);
    }
  },
};
