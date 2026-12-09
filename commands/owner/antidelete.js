'use strict';

/**
 * AntiDelete: recovers deleted messages (text, image, video, audio, sticker, document).
 * Messages are cached in memory and persisted to SQLite (antidelete_messages).
 */

const database = require('../../database');
const { downloadContentFromMessage } = require('@whiskeysockets/baileys');

const messageStore = new Map();
const pendingPersistence = new Map();
const PERSIST_DEBOUNCE_MS = 2_000;
const PERSIST_RETRY_INTERVAL_MS = 5_000;

let persistenceTimer = null;
let lastPersistenceErrorAt = 0;

const getMode = () => database.getAntideleteMode();
const getTimezone = () => database.getTimeZone();

const MEDIA_MAP = {
  imageMessage: 'image',
  videoMessage: 'video',
  audioMessage: 'audio',
  stickerMessage: 'sticker',
  documentMessage: 'document',
};
const VIEW_ONCE_WRAPPERS = [
  'viewOnceMessageV2Extension',
  'viewOnceMessageV2',
  'viewOnceMessage',
];

function isViewOnceMessage(raw) {
  let current = raw || {};
  for (let depth = 0; depth < 8; depth++) {
    if (VIEW_ONCE_WRAPPERS.some(key => current[key])) return true;
    const next =
      current.ephemeralMessage?.message ||
      current.viewOnceMessageV2Extension?.message ||
      current.viewOnceMessageV2?.message ||
      current.viewOnceMessage?.message ||
      current.documentWithCaptionMessage?.message;
    if (!next) break;
    current = next;
  }
  return false;
}

function unwrap(raw) {
  let current = raw || {};
  for (let depth = 0; depth < 8; depth++) {
    const next =
      current.ephemeralMessage?.message ||
      current.viewOnceMessageV2Extension?.message ||
      current.viewOnceMessageV2?.message ||
      current.viewOnceMessage?.message ||
      current.documentWithCaptionMessage?.message;
    if (!next) break;
    current = next;
  }
  return current;
}

function recordKey(chatId, messageId) {
  return `${String(chatId)}\u0000${String(messageId)}`;
}

// WhatsApp can expose one chat through a phone-number JID or a LID JID.
// The original message and revoke update may use different representations,
// especially for messages sent by group administrators. Sender role must not
// affect whether a message is captured or recovered.
function chatIdCandidates(key = {}) {
  return [...new Set([
    key.remoteJid,
    key.remoteJidAlt,
  ].filter(value => typeof value === 'string' && value && value !== 'status@broadcast'))];
}

function normaliseTimestamp(value) {
  const timestamp = Number(value);
  return Number.isFinite(timestamp) && timestamp > 0 ? timestamp : null;
}

// Encode Buffers/BigInts so the payload survives a JSON round trip in SQLite.
function encodeForDatabase(value, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return { __juneBigInt: value.toString() };
  if (Buffer.isBuffer(value)) return { __juneBuffer: value.toString('base64') };
  if (value instanceof Uint8Array) return { __juneBuffer: Buffer.from(value).toString('base64') };

  if (Array.isArray(value)) return value.map(item => encodeForDatabase(item, seen));
  if (typeof value !== 'object') return undefined;
  if (seen.has(value)) return undefined;
  seen.add(value);

  const output = {};
  for (const [key, item] of Object.entries(value)) {
    const encoded = encodeForDatabase(item, seen);
    if (encoded !== undefined) output[key] = encoded;
  }
  seen.delete(value);
  return output;
}

function decodeFromDatabase(value) {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map(decodeFromDatabase);
  if (typeof value !== 'object') return value;
  if (typeof value.__juneBuffer === 'string') {
    try { return Buffer.from(value.__juneBuffer, 'base64'); } catch (_) { return null; }
  }
  if (typeof value.__juneBigInt === 'string') return value.__juneBigInt;

  const output = {};
  for (const [key, item] of Object.entries(value)) output[key] = decodeFromDatabase(item);
  return output;
}

function toPersistentEntry(entry) {
  return {
    sender: String(entry.sender || ''),
    timestamp: normaliseTimestamp(entry.timestamp),
    type: String(entry.type || 'text'),
    mtype: entry.mtype ? String(entry.mtype) : null,
    text: entry.text === null || entry.text === undefined ? null : String(entry.text),
    inner: entry.mtype ? encodeForDatabase(entry.inner) : null,
  };
}

function fromPersistentEntry(payload, storedAt = null) {
  if (!payload || typeof payload !== 'object') return null;
  const type = String(payload.type || 'text');
  const mtype = payload.mtype ? String(payload.mtype) : null;
  const inner = payload.inner ? decodeFromDatabase(payload.inner) : null;
  if (type !== 'text' && (!mtype || !inner)) return null;

  return {
    sender: String(payload.sender || ''),
    timestamp: normaliseTimestamp(payload.timestamp),
    storedAt: Number.isFinite(Number(storedAt)) ? Number(storedAt) : null,
    type,
    mtype,
    inner,
    text: payload.text === null || payload.text === undefined ? null : String(payload.text),
  };
}

function reportPersistenceError(error) {
  // Anti-delete is intentionally quiet; persistence failures are non-fatal.
}

function schedulePersistence() {
  if (persistenceTimer) return;
  persistenceTimer = setTimeout(() => {
    persistenceTimer = null;
    flushPersistentMessages();
  }, PERSIST_DEBOUNCE_MS);
  persistenceTimer.unref?.();
}

function queuePersistentMessage(chatId, messageId, entry, persistImmediately = false) {
  const record = {
    chatId: String(chatId),
    messageId: String(messageId),
    payload: toPersistentEntry(entry),
    storedAt: entry.storedAt || Date.now(),
  };
  if (persistImmediately) {
    try {
      database.saveAntideleteMessage(record.chatId, record.messageId, record.payload, record.storedAt);
      return;
    } catch (_) {
      // Fall through to the retryable queue if the synchronous write fails.
    }
  }
  pendingPersistence.set(recordKey(chatId, messageId), record);
  schedulePersistence();
}

function flushPersistentMessages() {
  if (persistenceTimer) {
    clearTimeout(persistenceTimer);
    persistenceTimer = null;
  }

  let saved = 0;
  for (const [key, record] of [...pendingPersistence.entries()]) {
    try {
      database.saveAntideleteMessage(record.chatId, record.messageId, record.payload, record.storedAt);
      pendingPersistence.delete(key);
      saved += 1;
    } catch (error) {
      reportPersistenceError(error);
    }
  }
  return saved;
}

function getCachedEntry(chatId, messageId) {
  return messageStore.get(chatId)?.get(messageId) || null;
}

function getStoredEntry(chatId, messageId) {
  const cached = getCachedEntry(chatId, messageId);
  if (cached) return cached;

  try {
    const row = database.getAntideleteMessage(chatId, messageId);
    return row ? fromPersistentEntry(row.payload, row.storedAt) : null;
  } catch (error) {
    reportPersistenceError(error);
    return null;
  }
}

function getStoredEntryForKey(key, messageId) {
  for (const chatId of chatIdCandidates(key)) {
    const stored = getStoredEntry(chatId, messageId);
    if (stored) return { chatId, stored };
  }
  return null;
}

function removeStoredEntry(chatId, messageId) {
  const chatMap = messageStore.get(chatId);
  if (chatMap) {
    chatMap.delete(messageId);
    if (chatMap.size === 0) messageStore.delete(chatId);
  }
  pendingPersistence.delete(recordKey(chatId, messageId));

  try {
    database.deleteAntideleteMessage(chatId, messageId);
  } catch (error) {
    reportPersistenceError(error);
  }
}

const storeMessage = (msg) => {
  try {
    if (!msg?.key?.id || !msg.message) return;

    const chatIds = chatIdCandidates(msg.key);
    const chatId = chatIds[0];
    if (!chatId) return;

    const sender = msg.key.participant || msg.key.remoteJid;
    const isViewOnce = isViewOnceMessage(msg.message);
    const inner = unwrap(msg.message);
    const text =
      inner.conversation ||
      inner.extendedTextMessage?.text ||
      inner.imageMessage?.caption ||
      inner.videoMessage?.caption ||
      inner.documentMessage?.caption ||
      null;
    const mtype = Object.keys(MEDIA_MAP).find(key => inner[key]);
    if (!text && !mtype) return;

    const entry = {
      sender,
      timestamp: msg.messageTimestamp,
      storedAt: Date.now(),
      type: mtype ? MEDIA_MAP[mtype] : 'text',
      mtype: mtype || null,
      inner,
      text: text || null,
    };

    if (!messageStore.has(chatId)) messageStore.set(chatId, new Map());
    const chatMap = messageStore.get(chatId);
    chatMap.set(msg.key.id, entry);
    if (chatMap.size > 500) chatMap.delete(chatMap.keys().next().value);

    // Keep the primary and alternate JID forms. Revoke updates can use either
    // form, and this must work regardless of whether the sender is an admin.
    for (const candidate of chatIds) {
      if (!messageStore.has(candidate)) messageStore.set(candidate, new Map());
      messageStore.get(candidate).set(msg.key.id, entry);
      if (candidate !== chatId) queuePersistentMessage(candidate, msg.key.id, entry, isViewOnce);
    }
    queuePersistentMessage(chatId, msg.key.id, entry, isViewOnce);
  } catch (_) {}
};

async function downloadMedia(stored) {
  try {
    const { inner, mtype } = stored;
    if (!inner || !mtype || !inner[mtype]) return null;
    const stream = await downloadContentFromMessage(inner[mtype], MEDIA_MAP[mtype]);
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    return Buffer.concat(chunks);
  } catch {
    return null;
  }
}

async function getChatLabel(sock, chatId) {
  try {
    if (chatId.endsWith('@g.us')) {
      const meta = await sock.groupMetadata(chatId);
      return `👥 *${meta.subject}*`;
    }
    return `💬 DM (${chatId.split('@')[0]})`;
  } catch {
    return chatId.endsWith('@g.us')
      ? `👥 Group (${chatId.split('@')[0]})`
      : `💬 DM (${chatId.split('@')[0]})`;
  }
}

async function sendRecovered(sock, targetJid, stored, originChat) {
  const senderNum = stored.sender?.split('@')[0]?.split(':')[0] || 'Unknown';
  const typeEmoji = {
    image: '🖼️', video: '🎬', audio: '🎵',
    sticker: '🧩', document: '📄', text: '📝',
  }[stored.type] || '📝';

  const readmore = String.fromCharCode(8206).repeat(4001);
  const divider = '━━━━━━━━━━━━━━━━━━━━';
  const timestamp = stored.timestamp
    ? new Date(Number(stored.timestamp) * 1000).toLocaleString('en-GB', {
      hour12: false,
      timeZone: getTimezone(),
      day: '2-digit', month: '2-digit', year: 'numeric',
      hour: '2-digit', minute: '2-digit',
    })
    : new Date().toLocaleString();

  const chatLabel = originChat && originChat !== targetJid
    ? `\n📍 *Chat:* ${await getChatLabel(sock, originChat)}`
    : '';
  const mentions = stored.sender ? [stored.sender] : [];
  const meta =
    `🗑️ *DELETED MESSAGE* 🗑️\n` +
    `${divider}\n` +
    `👤 *From:* @${senderNum}\n` +
    `🕐 *Time:* ${timestamp}\n` +
    `${typeEmoji} *Type:* ${stored.type}` +
    chatLabel + '\n' +
    `${divider}\n${readmore}\n`;

  if (stored.type === 'text') {
    await sock.sendMessage(targetJid, {
      text: `${meta}📝 *Message:*\n${stored.text}\n${divider}`,
      mentions,
    });
    return;
  }

  const buffer = await downloadMedia(stored);
  if (!buffer) {
    await sock.sendMessage(targetJid, {
      text: `${meta}⚠️ _Media expired (CDN link gone)._\n${divider}`,
      mentions,
    });
    return;
  }

  const caption =
    `🗑️ *Deleted Message Recovered*\n${divider}\n` +
    `👤 *From:* @${senderNum}\n` +
    `🕐 *Time:* ${timestamp}\n` +
    `${typeEmoji} *Type:* ${stored.type}` +
    chatLabel +
    (stored.text ? `\n${divider}\n${readmore}\n📝 *Caption:*\n${stored.text}` : '') +
    `\n${divider}`;
  const textHeader = `${meta}${stored.text ? `📝 *Caption:*\n${stored.text}\n` : ''}${divider}`;

  if (stored.type === 'image') {
    await sock.sendMessage(targetJid, { image: buffer, caption, mentions });
  } else if (stored.type === 'video') {
    await sock.sendMessage(targetJid, {
      video: buffer,
      caption,
      mentions,
      mimetype: stored.inner?.videoMessage?.mimetype || 'video/mp4',
    });
  } else if (stored.type === 'audio') {
    const isVoice = stored.inner?.audioMessage?.ptt === true;
    await sock.sendMessage(targetJid, {
      audio: buffer,
      ptt: isVoice,
      mimetype: stored.inner?.audioMessage?.mimetype || 'audio/ogg; codecs=opus',
    });
    await sock.sendMessage(targetJid, { text: textHeader, mentions });
  } else if (stored.type === 'sticker') {
    await sock.sendMessage(targetJid, {
      sticker: buffer,
      mimetype: stored.inner?.stickerMessage?.mimetype || 'image/webp',
    });
    await sock.sendMessage(targetJid, { text: textHeader, mentions });
  } else if (stored.type === 'document') {
    await sock.sendMessage(targetJid, {
      document: buffer,
      mimetype: stored.inner?.documentMessage?.mimetype || 'application/octet-stream',
      fileName: stored.inner?.documentMessage?.fileName || 'file',
      caption,
      mentions,
    });
  }
}

function ownerJid(sock) {
  const id = sock.user?.id;
  if (!id) return null;
  return id.includes(':') ? id.split(':')[0] + '@s.whatsapp.net' : id;
}

const handleDelete = async (sock, revokeItems) => {
  try {
    const globalMode = getMode();
    const botJid = ownerJid(sock);
    if (!globalMode || globalMode === 'off') return;

    for (const item of revokeItems) {
      const deletedId = item.key?.id;
      if (!deletedId) continue;

      const found = getStoredEntryForKey(item.key, deletedId);
      if (!found) continue;
      const { chatId, stored } = found;

      const targetJid = globalMode === 'private' && botJid
        ? botJid
        : globalMode === 'chat'
          ? chatId
          : null;
      if (!targetJid) continue;

      await sendRecovered(sock, targetJid, stored, chatId);
      removeStoredEntry(chatId, deletedId);
    }
  } catch (_) {}
};

function getStoreStats() {
  let messages = 0;
  for (const chatMap of messageStore.values()) messages += chatMap.size;
  return {
    mode: getMode(),
    chats: messageStore.size,
    messages,
    pendingPersistence: pendingPersistence.size,
    persistentStore: 'SQLite antidelete_messages',
  };
}

setInterval(flushPersistentMessages, PERSIST_RETRY_INTERVAL_MS).unref();
global.__TEDDY_FLUSH_ANTIDELETE = flushPersistentMessages;
process.prependListener('exit', flushPersistentMessages);

const USAGE = '.antidelete on | chat | private | off | status';

function statusLabel(mode) {
  if (mode === 'chat') return '✅ ON (Chat)';
  if (mode === 'private') return '✅ ON (Private)';
  return '❌ OFF';
}

module.exports = {
  name: 'antidelete',
  aliases: ['antidel'],
  category: 'owner',
  description: 'Recover deleted messages',
  usage: USAGE,
  adminOnly: true,

  storeMessage,
  getStoredEntryForKey,
  handleDelete,
  getStoreStats,
  flush: flushPersistentMessages,
  flushPersistentMessages,

  async execute(sock, msg, args, extra) {
    const { reply } = extra;
    const sub = String(args[0] || '').toLowerCase().trim();

    if (!sub || sub === 'status') {
      return reply(`🗑️ Anti-Delete: *${statusLabel(getMode())}*\n\n${USAGE}`);
    }

    if (sub === 'on') {
      const current = getMode();
      const mode = current === 'private' ? 'private' : 'chat';
      database.setAntideleteMode(mode);
      return reply(mode === 'private'
        ? '🗑️ Anti-Delete is *ON* (Private). Deleted msgs go to owner DM.'
        : '🗑️ Anti-Delete is *ON* (Chat). Deleted msgs show in each chat.');
    }

    if (sub === 'chat') {
      database.setAntideleteMode('chat');
      return reply('🗑️ Anti-Delete set to *Chat*. Deleted msgs show in each chat.');
    }

    if (sub === 'private') {
      database.setAntideleteMode('private');
      return reply('🗑️ Anti-Delete set to *Private*. Deleted msgs go to owner DM.');
    }

    if (sub === 'off') {
      database.setAntideleteMode('off');
      return reply('🗑️ Anti-Delete set to *OFF*.');
    }

    return reply(`⚠️ Usage: ${USAGE}`);
  },
};
