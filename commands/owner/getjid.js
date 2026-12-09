'use strict';

const { fetchNewsletterMetadata } = require('../../utils/newsletterMetadata');

let giftedBtns;
try { giftedBtns = require('../../utils/teddyButtons'); } catch (_) { giftedBtns = null; }

const NEWSLETTER_ID_RE = /^120363\d{9,}$/;

function normalizeNewsletterJid(value) {
  const jid = String(value || '').trim();
  if (!jid) return jid;
  return jid.endsWith('@newsletter') ? jid : `${jid}@newsletter`;
}

function jidFromPayloadText(value) {
  const text = String(value || '');
  const match = text.match(/(120363\d{9,})@newsletter/) || text.match(/\b(120363\d{9,})\b/);
  return match ? normalizeNewsletterJid(match[1]) : null;
}

function recoverNewsletterJidFromMetadataError(error) {
  const message = String(error?.message || error || '');

  // 1. Official Baileys: the raw protobuf text is embedded in the JSON.parse
  //    error, so the JID is literal: `"\ufffd120363..." is not valid JSON`.
  if (/unexpected token|not valid json/i.test(message)) {
    const direct = jidFromPayloadText(message);
    if (direct) return direct;
  }

  // 2. JuneX-Baileys: mex.ts reports
  //    `w:mex returned a non-JSON payload (533 bytes, hex 04efbfbd01313230...)`.
  //    The payload is hex-encoded, so decode it before searching for the JID.
  const hex = message.match(/hex ([0-9a-f]+)/i);
  if (hex) {
    const decoded = jidFromPayloadText(Buffer.from(hex[1], 'hex').toString('utf8'));
    if (decoded) return decoded;
  }

  // 3. Same fork attaches the first bytes of the payload on error.data.raw.
  const raw = jidFromPayloadText(error?.data?.raw);
  if (raw) return raw;

  // 4. Last resort: anything stringifiable on the error (Boom puts the node in
  //    data when the response shape is unexpected).
  try {
    return jidFromPayloadText(JSON.stringify(error?.data || ''));
  } catch (_) {
    return null;
  }
}

/**
 * Resolve a channel invite code to { id, name }. The name comes free with the
 * same metadata call, so it costs nothing extra; when the library cannot parse
 * the answer we still recover the id from the error and leave the name empty.
 */
async function resolveNewsletterInvite(sock, inviteCode) {
  try {
    const metadata = await fetchNewsletterMetadata(sock, 'invite', inviteCode);
    const id = normalizeNewsletterJid(metadata?.id);
    return { id, name: typeof metadata?.name === 'string' ? metadata.name.trim() : null };
  } catch (error) {
    const recovered = recoverNewsletterJidFromMetadataError(error);
    if (recovered) return { id: recovered, name: null };
    throw error;
  }
}

async function resolveNewsletterInviteJid(sock, inviteCode) {
  return (await resolveNewsletterInvite(sock, inviteCode)).id;
}

/** Best-effort channel title for a @newsletter JID; never fails the command. */
async function newsletterName(sock, jid) {
  if (!String(jid || '').endsWith('@newsletter')) return null;
  try {
    const metadata = await fetchNewsletterMetadata(sock, 'jid', normalizeNewsletterJid(jid));
    const name = typeof metadata?.name === 'string' ? metadata.name.trim() : '';
    return name || null;
  } catch (_) {
    return null;
  }
}

async function resolveJid(sock, inputJid, chatJid = null) {
  if (!inputJid) return inputJid;
  inputJid = String(inputJid).trim();
  if (/@(g\.us|newsletter|s\.whatsapp\.net)$/.test(inputJid)) return inputJid;
  if (NEWSLETTER_ID_RE.test(inputJid)) return normalizeNewsletterJid(inputJid);
  if (inputJid.endsWith('@lid')) {
    if (chatJid?.endsWith('@g.us')) {
      try {
        const participant = (await sock.groupMetadata(chatJid)).participants?.find(p => p.id === inputJid);
        if (participant?.phoneNumber) return resolveJid(sock, participant.phoneNumber);
      } catch (_) {}
    }
    try {
      const pn = await sock.signalRepository?.lidMapping?.getPNForLID?.(inputJid);
      if (pn) return resolveJid(sock, pn);
    } catch (_) {}
    const cached = global.lidPhoneCache?.get(inputJid.split('@')[0]);
    return cached ? `${cached}@s.whatsapp.net` : inputJid;
  }
  const number = inputJid.split('@')[0].split(':')[0].replace(/\D/g, '');
  return number.length >= 7 ? `${number}@s.whatsapp.net` : inputJid;
}

async function sendJid(sock, msg, jid, name = null) {
  const chat = msg.key.remoteJid;
  const text = name
    ? `*📢 CHANNEL*\n${name}\n\n*JID*\n\`${jid}\``
    : `*JID*\n\`${jid}\``;
  if (giftedBtns?.sendInteractiveMessage) {
    try {
      return await giftedBtns.sendInteractiveMessage(
        sock,
        chat,
        {
          text,
          interactiveButtons: [{
            name: 'cta_copy',
            buttonParamsJson: JSON.stringify({ display_text: '📋 Copy JID', copy_code: jid })
          }]
        },
        { quoted: msg }
      );
    } catch (_) {}
  }
  return sock.sendMessage(chat, { text }, { quoted: msg });
}

const command = {
  name: 'getjid',
  aliases: ['jid', 'id'],
  category: 'owner',
  description: 'Get the JID of a chat, user, group or channel',
  async execute(sock, msg, args) {
    const chat = msg.key.remoteJid;
    try {
      const ctx = msg.message?.extendedTextMessage?.contextInfo
        || msg.message?.imageMessage?.contextInfo
        || msg.message?.videoMessage?.contextInfo;
      const mention = ctx?.mentionedJid?.[0];
      const quoted = ctx?.participant;
      let jid = chat;
      let name = null;
      // replying to (or forwarding) a channel post: the channel JID is in the context
      const quotedChannel = String(ctx?.remoteJid || '').endsWith('@newsletter') ? ctx.remoteJid : null;
      if (quotedChannel) {
        jid = normalizeNewsletterJid(quotedChannel);
        name = await newsletterName(sock, jid);
      } else if (quoted || mention) jid = await resolveJid(sock, quoted || mention, chat);
      else if (args.length) {
        const raw = args.join(' ');
        const channel = raw.match(/(?:whatsapp\.com\/channel|chat\.whatsapp\.com\/channel)\/([\w-]+)/i);
        const group = raw.match(/chat\.whatsapp\.com\/([\w-]+)/i);
        if (channel) {
          const resolved = await resolveNewsletterInvite(sock, channel[1]);
          jid = resolved.id;
          name = resolved.name;
        } else if (group) jid = (await sock.groupGetInviteInfo(group[1])).id;
        else jid = await resolveJid(sock, raw, chat);
      } else if (!chat.endsWith('@g.us')) jid = await resolveJid(sock, msg.key.participant || chat, chat);

      // channels: show the title above the JID when we can read it
      if (!name && String(jid).endsWith('@newsletter')) name = await newsletterName(sock, jid);
      return await sendJid(sock, msg, jid, name);
    } catch (error) {
      return sock.sendMessage(chat, { text: `❌ ${error.message}` }, { quoted: msg });
    }
  },
  resolveJid
};

module.exports = command;
module.exports.resolveJid = resolveJid;
module.exports.recoverNewsletterJidFromMetadataError = recoverNewsletterJidFromMetadataError;
