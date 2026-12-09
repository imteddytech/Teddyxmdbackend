'use strict';

/**
 * Shared view-once reveal helper for owner/sudo triggers and reveal commands.
 * Prefer the original cached message because WhatsApp may strip the download
 * URL/directPath from the quoted copy.
 */

const fs = require('fs');
const { pipeline } = require('stream/promises');
const { createTempFilePath, deleteTempFile } = require('../runtime/tempManager');
const { getDeliveryMode } = require('./viewOnceSettings');

const MEDIA_TYPES = Object.freeze({
  imageMessage: 'image',
  videoMessage: 'video',
  audioMessage: 'audio',
  stickerMessage: 'sticker',
  documentMessage: 'document',
});
const VIEW_ONCE_RETENTION_MS = 24 * 60 * 60 * 1000;
const VIEW_ONCE_WRAPPERS = Object.freeze([
  'viewOnceMessageV2Extension',
  'viewOnceMessageV2',
  'viewOnceMessage',
]);
const MESSAGE_WRAPPERS = Object.freeze([
  'ephemeralMessage',
  ...VIEW_ONCE_WRAPPERS,
  'documentWithCaptionMessage',
  'lottieStickerMessage',
]);
const MAX_MESSAGE_WRAPPER_DEPTH = 5;

function getMessageContextInfo(message) {
  const queue = [message];
  const seen = new Set();
  let fallback = null;
  while (queue.length) {
    const current = queue.shift();
    if (!current || typeof current !== 'object' || seen.has(current)) continue;
    seen.add(current);
    if (current.contextInfo && typeof current.contextInfo === 'object') {
      if (current.contextInfo.quotedMessage || current.contextInfo.stanzaId) return current.contextInfo;
      fallback ||= current.contextInfo;
    }
    for (const [key, value] of Object.entries(current)) {
      if (key === 'quotedMessage' || key === 'contextInfo') continue;
      if (value && typeof value === 'object') queue.push(value);
    }
  }
  return fallback;
}

function isSingleEmojiTrigger(text) {
  const value = String(text || '').trim();
  if (!value || value.length > 64) return false;
  const count = typeof Intl.Segmenter === 'function'
    ? Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(value)).length
    : Array.from(value).length;
  return count === 1 && /^\p{Emoji}/u.test(value) && !/^[a-zA-Z0-9./#]/.test(value);
}

function isStickerTrigger(message) {
  return !!(message?.stickerMessage || message?.lottieStickerMessage);
}

function unwrapViewOnceFull(message) {
  let current = message || {};
  for (let depth = 0; depth < MAX_MESSAGE_WRAPPER_DEPTH; depth++) {
    const wrapper = MESSAGE_WRAPPERS.find(key => current[key]?.message);
    if (!wrapper) break;
    current = current[wrapper].message;
  }
  return current;
}

const unwrapMessage = unwrapViewOnceFull;

function isViewOnceMessage(message) {
  let current = message || {};
  for (let depth = 0; depth < MAX_MESSAGE_WRAPPER_DEPTH; depth++) {
    if (VIEW_ONCE_WRAPPERS.some(key => current[key])) return true;
    const wrapper = MESSAGE_WRAPPERS.find(key => current[key]?.message);
    if (!wrapper) {
      return Object.keys(MEDIA_TYPES).some(key => current[key]?.viewOnce === true);
    }
    current = current[wrapper].message;
  }
  return false;
}

function getMediaInfo(message) {
  const content = unwrapMessage(message);
  for (const [messageType, mediaType] of Object.entries(MEDIA_TYPES)) {
    if (content[messageType]) return { messageType, mediaType, content: content[messageType] };
  }
  return null;
}

function hasDownloadLocation(media) {
  return !!(media && (media.url || media.directPath || media.mediaKey));
}

async function downloadMediaToFile(candidates, filePath, baileys, sock) {
  let lastError = null;
  for (const media of candidates) {
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      if (media.fullMessage && media.messageKey?.id && typeof baileys.downloadMediaMessage === 'function') {
        const fullMessage = { key: media.messageKey, message: media.fullMessage };
        if (!media.content.url && !media.content.directPath && media.content.mediaKey &&
            typeof sock?.updateMediaMessage === 'function') {
          try {
            await sock.updateMediaMessage(fullMessage);
          } catch (error) {
            lastError = error;
          }
        }
        let logger;
        try {
          logger = require('pino')({ level: 'silent' });
        } catch (_) {
          logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
        }
        try {
          const buffer = await baileys.downloadMediaMessage(
            fullMessage,
            'buffer',
            {},
            {
              logger,
              ...(typeof sock?.updateMediaMessage === 'function'
                ? { reuploadRequest: (failedMessage) => sock.updateMediaMessage(failedMessage) }
                : {}),
            }
          );
          if (Buffer.isBuffer(buffer) && buffer.length) fs.writeFileSync(filePath, buffer);
        } catch (error) {
          lastError = error;
        }
      }
      if (!fs.existsSync(filePath) || fs.statSync(filePath).size === 0) {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
        const stream = await baileys.downloadContentFromMessage(media.content, media.mediaType);
        await pipeline(stream, fs.createWriteStream(filePath));
      }
      if (!fs.existsSync(filePath) || fs.statSync(filePath).size === 0) {
        throw new Error('Download returned no data');
      }
      return media;
    } catch (error) {
      lastError = error;
      try {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      } catch (_) {}
    }
  }

  const reason = lastError?.message ? `: ${lastError.message}` : '';
  throw new Error(`All available media payloads failed to download${reason}`);
}

function getCachedOriginal(ctx, msg) {
  if (!ctx?.stanzaId) return null;
  try {
    const antidelete = require('../../commands/owner/antidelete');
    const key = {
      remoteJid: ctx.remoteJid || msg.key?.remoteJid,
      remoteJidAlt: ctx.remoteJidAlt || msg.key?.remoteJidAlt,
    };
    const result = antidelete.getStoredEntryForKey?.(key, ctx.stanzaId);
    const stored = result?.stored;
    if (!stored) return null;

    const storedAt = Number(stored.storedAt);
    if (Number.isFinite(storedAt) && storedAt > 0 && Date.now() - storedAt >= VIEW_ONCE_RETENTION_MS) {
      return null;
    }
    return stored;
  } catch (error) {
    console.warn('[viewonce] cached original lookup failed:', error.message || error);
    return null;
  }
}

function getStoredWAMessage(sock, ctx, msg, chatId) {
  if (!ctx?.stanzaId) return null;
  const key = {
    remoteJid: ctx.remoteJid || msg.key?.remoteJid || chatId,
    remoteJidAlt: ctx.remoteJidAlt || msg.key?.remoteJidAlt,
    participant: ctx.participant,
    id: ctx.stanzaId,
  };
  try {
    const store = sock?.botStore;
    if (typeof store?.getMessageForKey === 'function') return store.getMessageForKey(key);
    const jids = [key.remoteJid, key.remoteJidAlt].filter(Boolean);
    for (const jid of jids) {
      const stored = store?.messages?.get?.(jid)?.get?.(key.id);
      if (stored?.message) return stored;
    }
  } catch (error) {
    console.warn('[viewonce] message-store lookup failed:', error.message || error);
  }
  return null;
}

async function revealViewOnce(sock, msg, extra = {}) {
  const chatId = extra.from || msg.key?.remoteJid;
  const userId = sock.user?.id || '';
  const selfJid = userId
    ? (userId.includes(':') ? `${userId.split(':')[0]}@s.whatsapp.net` : userId)
    : chatId;
  const deliveryMode = extra.deliveryMode || getDeliveryMode();
  const targetJid = extra.targetJid || (deliveryMode === 'public'
    ? chatId
    : (extra.ownerJid || extra.sender || selfJid || chatId));

  let tmpPath = null;
  let recoveredMessageType = null;
  try {
    const ctx = extra.originalMessage?.message
      ? {
        stanzaId: extra.originalMessage.key?.id,
        remoteJid: extra.originalMessage.key?.remoteJid || chatId,
        remoteJidAlt: extra.originalMessage.key?.remoteJidAlt,
        quotedMessage: extra.originalMessage.message,
      }
      : getMessageContextInfo(msg.message);

    if (!ctx?.stanzaId && !ctx?.quotedMessage) {
      return { status: 'missing-quote' };
    }

    const originalMessage = extra.originalMessage || getStoredWAMessage(sock, ctx, msg, chatId);
    const antideleteCached = getCachedOriginal(ctx, msg);
    const quoted = ctx.quotedMessage || originalMessage?.message || antideleteCached?.inner;
    if (!quoted) {
      return { status: 'missing-quote' };
    }
    const verifiedViewOnceSource = [
      originalMessage?.message,
      ctx.quotedMessage,
      antideleteCached?.inner,
    ].find(isViewOnceMessage);
    if (!verifiedViewOnceSource) {
      return { status: 'not-view-once', messageType: getMediaInfo(quoted)?.messageType || null };
    }
    const quotedMedia = getMediaInfo(verifiedViewOnceSource) || getMediaInfo(quoted);
    recoveredMessageType = quotedMedia?.messageType || null;
    if (!quotedMedia || !Object.hasOwn(MEDIA_TYPES, quotedMedia.messageType)) {
      return { status: 'unsupported-media', messageType: recoveredMessageType };
    }

    const quotedKey = {
      remoteJid: ctx.remoteJid || chatId,
      remoteJidAlt: ctx.remoteJidAlt || msg.key?.remoteJidAlt,
      participant: ctx.participant,
      id: ctx.stanzaId,
    };
    const sources = [
      { message: originalMessage?.message, key: originalMessage?.key || quotedKey },
      { message: antideleteCached?.inner, key: quotedKey },
      { message: ctx.quotedMessage, key: quotedKey },
    ];
    const candidates = [];
    for (const source of sources) {
      if (!source.message) continue;
      const info = getMediaInfo(source.message);
      // WhatsApp may strip URL/directPath/mediaKey after the view-once is
      // opened. Keep a complete keyed message so downloadMediaMessage can
      // request a reupload before falling back to downloadContentFromMessage.
      if (!info || info.messageType !== quotedMedia.messageType ||
          (!hasDownloadLocation(info.content) && !source.key?.id)) continue;
      if (candidates.some((candidate) => candidate.content === info.content)) continue;
      candidates.push({ ...info, fullMessage: source.message, messageKey: source.key });
    }
    if (!candidates.length) {
      throw new Error('No downloadable media data was found in the quoted message or cache');
    }

    const ext = quotedMedia.messageType === 'imageMessage'
      ? 'jpg'
      : quotedMedia.messageType === 'videoMessage'
        ? 'mp4'
        : quotedMedia.messageType === 'stickerMessage'
          ? 'webp'
          : quotedMedia.messageType === 'documentMessage'
            ? (String(quotedMedia.content.fileName || '').split('.').pop().toLowerCase().match(/^[a-z0-9]{1,8}$/)?.[0] || 'bin')
            : 'audio';
    tmpPath = createTempFilePath('vv', ext);
    let importedBaileys;
    try {
      importedBaileys = require('@whiskeysockets/baileys');
    } catch (error) {
      if (!['ERR_REQUIRE_ESM', 'ERR_REQUIRE_ASYNC_MODULE'].includes(error?.code)) throw error;
      importedBaileys = await import('@whiskeysockets/baileys');
    }
    const baileys = {
      ...(importedBaileys?.default && typeof importedBaileys.default === 'object' ? importedBaileys.default : {}),
      ...importedBaileys,
    };
    if (typeof baileys.downloadContentFromMessage !== 'function') {
      throw new Error('The active Baileys package does not expose downloadContentFromMessage');
    }
    const media = await downloadMediaToFile(candidates, tmpPath, baileys, sock);

    const caption = media.content.caption || '';
    if (media.messageType === 'imageMessage') {
      await sock.sendMessage(targetJid, {
        image: { url: tmpPath },
        caption: caption || '🖼️ *ViewOnce Image*',
      });
    } else if (media.messageType === 'videoMessage') {
      await sock.sendMessage(targetJid, {
        video: { url: tmpPath },
        caption: caption || '🎬 *ViewOnce Video*',
        mimetype: media.content.mimetype || 'video/mp4',
        gifPlayback: !!media.content.gifPlayback,
      });
    } else if (media.messageType === 'audioMessage') {
      await sock.sendMessage(targetJid, {
        audio: { url: tmpPath },
        mimetype: media.content.mimetype || 'audio/mp4',
        ptt: !!media.content.ptt,
      });
      if (caption) await sock.sendMessage(targetJid, { text: caption });
    } else if (media.messageType === 'stickerMessage') {
      await sock.sendMessage(targetJid, {
        sticker: { url: tmpPath },
        mimetype: media.content.mimetype || 'image/webp',
      });
      if (caption) await sock.sendMessage(targetJid, { text: caption });
    } else {
      await sock.sendMessage(targetJid, {
        document: { url: tmpPath },
        caption,
        mimetype: media.content.mimetype || 'application/octet-stream',
        fileName: media.content.fileName || `viewonce.${ext}`,
      });
    }

    if (!extra.suppressReaction) {
      await sock.sendMessage(chatId, { react: { text: '✅', key: msg.key } });
    }
    return { status: 'delivered', messageType: recoveredMessageType };
  } catch (error) {
    console.warn('[viewonce] trigger did not deliver media:', error.message || error);
    return { status: 'failed', error: error?.message || String(error), messageType: recoveredMessageType };
  } finally {
    if (tmpPath) deleteTempFile(tmpPath);
  }
}

module.exports = {
  revealViewOnce,
  getMessageContextInfo,
  isViewOnceMessage,
  unwrapMessage,
  isSingleEmojiTrigger,
  isStickerTrigger,
};
