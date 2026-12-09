'use strict';

const fs = require('fs');
const { pipeline } = require('stream/promises');
const { createTempFilePath, deleteTempFile } = require('../../utils/runtime/tempManager');

const MEDIA_TYPES = Object.freeze({
  imageMessage: 'image',
  videoMessage: 'video',
  audioMessage: 'audio',
});
const WRAPPERS = Object.freeze([
  'ephemeralMessage',
  'viewOnceMessageV2Extension',
  'viewOnceMessageV2',
  'viewOnceMessage',
  'documentWithCaptionMessage',
]);

function unwrapMessage(message) {
  let current = message || {};
  for (let depth = 0; depth < 8; depth++) {
    const wrapper = WRAPPERS.find(key => current[key]?.message);
    if (!wrapper) break;
    current = current[wrapper].message;
  }
  return current;
}

function isViewOnce(message) {
  let current = message || {};
  for (let depth = 0; depth < 8; depth++) {
    if (WRAPPERS.slice(1, 4).some(key => current[key])) return true;
    const wrapper = WRAPPERS.find(key => current[key]?.message);
    if (!wrapper) {
      return Object.keys(MEDIA_TYPES).some(key => current[key]?.viewOnce === true);
    }
    current = current[wrapper].message;
  }
  return false;
}

function getQuotedMedia(quoted) {
  const content = unwrapMessage(quoted);
  for (const [messageType, mediaType] of Object.entries(MEDIA_TYPES)) {
    if (content[messageType]) {
      return { messageType, mediaType, content: content[messageType] };
    }
  }
  return null;
}

module.exports = {
  name: 'toviewonce',
  aliases: ['tovo', 'tovv', 'tvo'],
  category: 'owner',
  ownerOnly: true,
  description: 'Resend replied-to image, video, or audio as view-once media',
  usage: '.toviewonce (reply to an image, video, or audio message)',

  async execute(sock, msg, args, extra = {}) {
    const chatId = extra.from || msg.key?.remoteJid;
    const message = unwrapMessage(msg.message);
    const context = message?.extendedTextMessage?.contextInfo ||
      message?.imageMessage?.contextInfo ||
      message?.videoMessage?.contextInfo ||
      message?.audioMessage?.contextInfo ||
      message?.documentMessage?.contextInfo;
    const quoted = context?.quotedMessage;

    if (!quoted) {
      return await extra.reply('Reply to an image, video, or audio message with `.toviewonce`.');
    }
    if (isViewOnce(quoted)) {
      return await extra.reply('That message is already view-once.');
    }

    const media = getQuotedMedia(quoted);
    if (!media) {
      return await extra.reply('Only image, video, and audio messages can be resent as view-once.');
    }
    if (!media.content.url && !media.content.directPath) {
      return await extra.reply('The quoted media has no downloadable data. Try a recent media message.');
    }

    let tmpPath = null;
    try {
      const importedBaileys = require('@whiskeysockets/baileys');
      const baileys = importedBaileys?.default?.downloadContentFromMessage
        ? importedBaileys.default
        : importedBaileys;
      if (typeof baileys.downloadContentFromMessage !== 'function') {
        throw new Error('The active Baileys package does not expose downloadContentFromMessage');
      }

      const extension = media.messageType === 'imageMessage'
        ? 'jpg'
        : media.messageType === 'videoMessage'
          ? 'mp4'
          : 'audio';
      tmpPath = createTempFilePath('toviewonce', extension);
      const stream = await baileys.downloadContentFromMessage(media.content, media.mediaType);
      await pipeline(stream, fs.createWriteStream(tmpPath));
      if (!fs.existsSync(tmpPath) || fs.statSync(tmpPath).size === 0) {
        throw new Error('Media download returned no data');
      }

      if (media.messageType === 'imageMessage') {
        await sock.sendMessage(chatId, {
          image: { url: tmpPath },
          ...(media.content.caption ? { caption: media.content.caption } : {}),
          viewOnce: true,
        }, { quoted: msg });
      } else if (media.messageType === 'videoMessage') {
        await sock.sendMessage(chatId, {
          video: { url: tmpPath },
          ...(media.content.caption ? { caption: media.content.caption } : {}),
          mimetype: media.content.mimetype || 'video/mp4',
          gifPlayback: !!media.content.gifPlayback,
          viewOnce: true,
        }, { quoted: msg });
      } else {
        await sock.sendMessage(chatId, {
          audio: { url: tmpPath },
          mimetype: media.content.mimetype || 'audio/mp4',
          ptt: !!media.content.ptt,
          viewOnce: true,
        }, { quoted: msg });
      }

      await sock.sendMessage(chatId, { react: { text: '✅', key: msg.key } });
    } catch (error) {
      await extra.reply(`❌ Could not convert the quoted media to view-once: ${error.message || 'Unknown error'}`);
    } finally {
      if (tmpPath) deleteTempFile(tmpPath);
    }
  },
};
