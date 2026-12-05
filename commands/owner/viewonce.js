'use strict';
const { downloadMediaMessage, downloadContentFromMessage } = require('@whiskeysockets/baileys');

const MAX_BYTES = 64 * 1024 * 1024;

function unwrap(msg) {
  let cur = msg;
  for (let i = 0; i < 8 && cur; i++) {
    const inner = cur.viewOnceMessageV2?.message
      || cur.viewOnceMessageV2Extension?.message
      || cur.viewOnceMessage?.message
      || cur.ephemeralMessage?.message
      || cur.documentWithCaptionMessage?.message
      || cur.editedMessage?.message;
    if (!inner) break;
    cur = inner;
  }
  return cur || null;
}

function findMedia(content) {
  if (!content) return null;
  if (content.imageMessage) return { kind: 'image', node: content.imageMessage };
  if (content.videoMessage) return { kind: 'video', node: content.videoMessage };
  if (content.audioMessage) return { kind: 'audio', node: content.audioMessage };
  if (content.stickerMessage) return { kind: 'sticker', node: content.stickerMessage };
  if (content.documentMessage) return { kind: 'document', node: content.documentMessage };
  if (content.contactMessage) return { kind: 'contact', node: content.contactMessage };
  if (content.locationMessage) return { kind: 'location', node: content.locationMessage };
  if (content.liveLocationMessage) return { kind: 'livelocation', node: content.liveLocationMessage };
  if (content.pollCreationMessage) return { kind: 'poll', node: content.pollCreationMessage };
  if (content.pollCreationMessageV2) return { kind: 'poll', node: content.pollCreationMessageV2 };
  if (content.pollCreationMessageV3) return { kind: 'poll', node: content.pollCreationMessageV3 };
  if (content.reactionMessage) return { kind: 'text', node: { text: content.reactionMessage.text || '' } };
  if (typeof content.conversation === 'string' && content.conversation.length) {
    return { kind: 'text', node: { text: content.conversation } };
  }
  if (content.extendedTextMessage?.text) {
    return { kind: 'text', node: { text: content.extendedTextMessage.text } };
  }
  // GIF / video with gifPlayback is still videoMessage, handled above
  return null;
}

const num = (v) => (v && typeof v === 'object' && typeof v.toNumber === 'function' ? v.toNumber() : Number(v) || 0);

// Maps our kind -> Baileys downloadContentFromMessage type
function downloadTypeFor(kind) {
  if (kind === 'sticker') return 'sticker';
  if (kind === 'document') return 'document';
  return kind; // image, video, audio
}

function buildPayload(kind, buffer, node = {}) {
  const caption = '👁️ *Recovered* ✅';
  if (kind === 'text') return { text: `👁️ *Recovered* ✅\n\n${node.text || buffer?.toString() || ''}` };
  if (kind === 'image') return { image: buffer, caption, mimetype: node.mimetype || 'image/jpeg' };
  if (kind === 'video') return { video: buffer, caption, mimetype: node.mimetype || 'video/mp4', gifPlayback: Boolean(node.gifPlayback) };
  if (kind === 'audio') return { audio: buffer, mimetype: node.mimetype || 'audio/mpeg', ptt: Boolean(node.ptt) };
  if (kind === 'sticker') return { sticker: buffer, mimetype: node.mimetype || 'image/webp' };
  if (kind === 'document') return { document: buffer, mimetype: node.mimetype || 'application/octet-stream', fileName: node.fileName || node.title || 'document' };
  if (kind === 'contact') {
    // Contact has no media to download, vcard is in node itself
    const vcard = node.vcard || '';
    const displayName = node.displayName || node.vcard?.match(/FN:(.*)/)?.[1]?.trim() || 'Contact';
    return { contacts: { displayName, contacts: [{ vcard }] } };
  }
  if (kind === 'location') {
    return { location: { degreesLatitude: node.degreesLatitude, degreesLongitude: node.degreesLongitude, comment: node.comment ? `👁️ *Recovered* ✅\n\n${node.comment}` : '👁️ *Recovered* ✅' } };
  }
  if (kind === 'livelocation') {
    return { location: { degreesLatitude: node.degreesLatitude, degreesLongitude: node.degreesLongitude, comment: '👁️ *Recovered* ✅ (Live Location)' } };
  }
  if (kind === 'poll') {
    const q = node.name || node.question || 'Poll';
    const options = (node.options || []).map((o) => `- ${o.optionName || o.name || o}`).join('\n');
    return { text: `👁️ *Recovered* ✅\n\n📊 *${q}*\n${options}` };
  }
  return { text: `👁️ *Recovered* ✅\n\n${node.text || ''}` };
}

// Types that need NO download - data is already in the node
function isNoDownload(kind) {
  return ['text', 'contact', 'location', 'livelocation', 'poll'].includes(kind);
}

function getSelfJid(sock) {
  const candidates = [sock?.user?.id, sock?.user?.lid, sock?.user?.jid].filter(Boolean);
  for (const candidate of candidates) {
    const jid = String(candidate).trim();
    if (jid.includes('@')) return jid.replace(/:\d+(?=@)/, '');
  }
  throw new Error('Could not determine the bot WhatsApp JID for .vv2');
}

async function handler(sock, message, args, context = {}) {
  const chatId = context.chatId || message.key.remoteJid;
  const targetJid = context.targetJid || chatId;
  const q = { quoted: message };
  const say = (text) => sock.sendMessage(chatId, { text }, q);
  const react = (e) => sock.sendMessage(chatId, { react: { text: e, key: message.key } }).catch(() => {});

  const root = unwrap(message.message);
  const ci = root?.extendedTextMessage?.contextInfo || root?.imageMessage?.contextInfo || root?.videoMessage?.contextInfo || root?.documentMessage?.contextInfo || root?.stickerMessage?.contextInfo;
  if (!ci?.quotedMessage) return say('📌 *Usage:* reply to a view-once photo, video, voice note, text, sticker, document, contact, location or poll with .vv');

  let cached = null;
  try { cached = require('../lib/vvCache').get(ci.stanzaId); } catch (_) {}
  if (cached) {
    await react('⏳');
    if (isNoDownload(cached.kind)) {
      await sock.sendMessage(targetJid, buildPayload(cached.kind, null, { ...cached, text: cached.text || cached.buffer?.toString() }), q);
    } else {
      await sock.sendMessage(targetJid, buildPayload(cached.kind, cached.buffer, cached), q);
    }
    return react('✅');
  }

  const sources = [];
  try {
    const store = require('../lib/lightweight_store');
    const orig = await store.loadMessage(chatId, ci.stanzaId);
    if (orig && orig.message) sources.push({ key: orig.key, content: unwrap(orig.message) });
  } catch (_) {}
  sources.push({ key: { remoteJid: chatId, id: ci.stanzaId, participant: ci.participant, fromMe: false }, content: unwrap(ci.quotedMessage) });

  const usable = sources.map((x) => ({ ...x, media: findMedia(x.content) })).filter((x) => x.media);
  if (!usable.length) return say('❌ *No photo, video, audio, text, sticker, document, contact, location or poll found in that message.*');
  const media = usable[0].media;

  // No-download types: text, contact, location, poll
  if (isNoDownload(media.kind)) {
    await react('⏳');
    await sock.sendMessage(targetJid, buildPayload(media.kind, null, media.node), q);
    return react('✅');
  }

  if (num(media.node.fileLength) > MAX_BYTES) return say('❌ *Media too big (max 64 MB).*');

  await react('⏳');
  let buffer = null;
  for (const src of usable) {
    if (isNoDownload(src.media.kind)) continue;
    const msg = { key: src.key, message: src.content };
    try {
      buffer = await downloadMediaMessage(msg, 'buffer', {}, { reuploadRequest: sock.updateMediaMessage });
    } catch (_) {
      try { buffer = await downloadMediaMessage(msg, 'buffer', {}); } catch (_) {}
      if ((!buffer || !buffer.length) && typeof downloadContentFromMessage === 'function') {
        try {
          const chunks = [];
          for await (const c of await downloadContentFromMessage(src.media.node, downloadTypeFor(src.media.kind))) chunks.push(c);
          buffer = Buffer.concat(chunks);
        } catch (_) {}
      }
    }
    if (buffer && buffer.length) break;
  }

  if (!buffer || !buffer.length) {
    await react('❌');
    return say('❌ *Could not download this media (expired or already opened).*');
  }

  await sock.sendMessage(targetJid, buildPayload(media.kind, buffer, media.node), q);
  await react('✅');
}

module.exports = {
  name: 'viewonce',
  aliases: ['vv', 'vv2', 'rvo', 'readvo', 'readviewonce'],
  category: 'owner',
  ownerOnly: true,
  description: 'Recover a view-once photo, video, voice note, text, sticker, document, contact, location or poll',
  usage: '.vv (reply to a view-once)',

  async execute(sock, msg, args, extra) {
    const chatId = extra.from || msg.key?.remoteJid;
    const command = String(extra.command || '').toLowerCase();
    const isVv2 = command === 'vv2';
    const targetJid = isVv2 ? getSelfJid(sock) : chatId;

    await handler(sock, msg, args, { chatId, targetJid });

    if (isVv2) {
      await sock.sendMessage(chatId, { text: '✅ View Once media sent to your DM.' }, { quoted: msg }).catch(() => {});
    }
  },

  handler
};