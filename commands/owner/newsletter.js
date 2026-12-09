/**
 * Newsletter / Channel Info — full metadata for a WhatsApp channel.
 *
 * Accepts a channel link, a bare invite code, a numeric channel id, a
 * @newsletter JID, or a reply to a channel post.
 *
 * Field names follow Baileys' NewsletterMetadata: `subscribers`, `creation_time`
 * and `picture.url`. (The previous version read `subscriberCount`,
 * `creationTime` and `image`, which do not exist — so followers/created/photo
 * never rendered.) On JuneX-Baileys >= 1.1.8 these are also decoded from the
 * binary w:mex payload WhatsApp answers with, so a channel that fails the JSON
 * parse still returns its name, description and follower count.
 */

const database = require('../../database');
const { fetchNewsletterMetadata } = require('../../utils/newsletterMetadata');

let giftedBtns;
try { giftedBtns = require('../../utils/teddyButtons'); } catch (_) { giftedBtns = null; }

const NEWSLETTER_ID_RE = /^120363\d{9,}$/;
// invite codes are base64url-ish: they can contain - and _
const INVITE_CODE_RE = /^[A-Za-z0-9_-]{15,40}$/;

function normalizeNewsletterJid(value) {
  const jid = String(value || '').trim();
  if (!jid) return jid;
  return jid.endsWith('@newsletter') ? jid : `${jid}@newsletter`;
}

function getChannelInviteCode(link) {
  try {
    if (!link) return null;

    let cleanLink = String(link).trim().split('?')[0].split('#')[0];
    if (!cleanLink) return null;

    const slashMatch = cleanLink.match(/channel\/([A-Za-z0-9_-]+)/i);
    if (slashMatch) return slashMatch[1];

    // last path segment of a pasted URL without the channel/ prefix
    if (/^https?:\/\//i.test(cleanLink)) {
      const parts = cleanLink.replace(/\/+$/, '').split('/');
      const last = parts[parts.length - 1];
      if (last && INVITE_CODE_RE.test(last)) return last;
    }

    if (INVITE_CODE_RE.test(cleanLink)) return cleanLink;
    return null;
  } catch (_) {
    return null;
  }
}

/**
 * Turn whatever the user sent into { type, key } for sock.newsletterMetadata().
 */
function resolveTarget(msg, args) {
  const ctx = msg.message?.extendedTextMessage?.contextInfo
    || msg.message?.imageMessage?.contextInfo
    || msg.message?.videoMessage?.contextInfo;

  const raw = (args || []).join(' ').trim();

  if (raw) {
    const invite = getChannelInviteCode(raw);
    const asJid = raw.match(/(\d{15,20})@newsletter/);
    if (asJid) return { type: 'jid', key: normalizeNewsletterJid(asJid[1]) };
    if (NEWSLETTER_ID_RE.test(raw)) return { type: 'jid', key: normalizeNewsletterJid(raw) };
    if (invite && !NEWSLETTER_ID_RE.test(invite)) return { type: 'invite', key: invite };
  }

  // replying to a channel post: the quoted context carries the channel JID
  const quotedChannel = String(ctx?.remoteJid || '').endsWith('@newsletter') ? ctx.remoteJid : null;
  if (quotedChannel) return { type: 'jid', key: normalizeNewsletterJid(quotedChannel) };

  // the command posted inside a channel
  const chat = String(msg.key?.remoteJid || '');
  if (chat.endsWith('@newsletter')) return { type: 'jid', key: normalizeNewsletterJid(chat.split('@')[0]) };

  return null;
}

function formatCount(value) {
  const count = Number(value);
  if (!Number.isFinite(count) || count <= 0) return null;
  const pretty = count.toLocaleString('en-US');
  if (count < 1000) return pretty;
  const short = count >= 1_000_000
    ? `${(count / 1_000_000).toFixed(1)}M`
    : `${(count / 1000).toFixed(1)}K`;
  return `${pretty} (${short})`;
}

function formatDate(seconds) {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value <= 0) return null;
  return new Date(value * 1000).toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric'
  });
}

function buildCard(meta, prefix) {
  const botName = database.getBotSetting('botName') || 'JUNE ULTRA';
  const id = meta?.id ? normalizeNewsletterJid(meta.id) : null;
  const numericId = id ? id.split('@')[0] : 'N/A';

  const lines = ['┏━━『 📢 CHANNEL INFO 』━━'];

  if (meta?.name) lines.push(`➥ Name       ➜ ${meta.name}`);
  lines.push(`➥ ID         ➜ ${numericId}`);
  if (id) lines.push(`➥ JID        ➜ ${id}`);

  const followers = formatCount(meta?.subscribers ?? meta?.subscriberCount);
  if (followers) lines.push(`➥ Followers  ➜ ${followers}`);

  const verification = meta?.verification
    ? (meta.verification === 'VERIFIED' ? '✅ Verified' : '☑️ Not verified')
    : null;
  if (verification) lines.push(`➥ Verified   ➜ ${verification}${meta?.state ? ` · ${meta.state}` : ''}`);

  const created = formatDate(meta?.creation_time ?? meta?.creationTime);
  if (created) lines.push(`➥ Created    ➜ ${created}`);

  if (meta?.invite) {
    lines.push(`➥ Invite     ➜ ${meta.invite}`);
    lines.push(`➥ Link       ➜ https://whatsapp.com/channel/${meta.invite}`);
  }

  const description = String(meta?.description || '').trim();
  if (description) {
    const trimmed = description.length > 300 ? `${description.slice(0, 300)}…` : description;
    lines.push(`➥ About      ➜ ${trimmed.split('\n').join('\n                 ')}`);
  }

  // A response that carries nothing but the id means the library never decoded
  // WhatsApp's binary metadata payload (anything older than junexbaileys 1.1.8).
  if (!meta?.name && !followers && !description && !meta?.invite) {
    lines.push('➥ Note       ➜ WhatsApp answered with the id only — no name/followers');
    lines.push('             ➜ Update @whiskeysockets/baileys to junexbaileys 1.1.8+');
  }
  lines.push(`➥ Tip        ➜ ${prefix}cinfo <link|id>`);
  lines.push(`➥ Powered By ➜ ${botName}`, '┗━━━━━━━━━━━━━━━━');

  return lines.join('\n');
}

function buildButtons(meta) {
  const buttons = [];
  const id = meta?.id ? normalizeNewsletterJid(meta.id) : null;
  if (meta?.invite) {
    buttons.push({
      name: 'cta_url',
      buttonParamsJson: JSON.stringify({
        display_text: '📢 Open channel',
        url: `https://whatsapp.com/channel/${meta.invite}`
      })
    });
  }
  if (id) {
    buttons.push({
      name: 'cta_copy',
      buttonParamsJson: JSON.stringify({ display_text: '📋 Copy JID', copy_code: id })
    });
  }
  return buttons;
}

function pictureUrl(meta) {
  const directPath = meta?.picture?.url || meta?.picture?.directPath || null;
  if (!directPath) return null;
  return /^https?:\/\//i.test(directPath) ? directPath : `https://pps.whatsapp.net${directPath}`;
}

async function sendCard(sock, chatId, msg, meta, text) {
  const image = pictureUrl(meta);
  const buttons = buildButtons(meta);

  if (giftedBtns?.sendInteractiveMessage && buttons.length) {
    try {
      const payload = { text, footer: '> Channel Info', interactiveButtons: buttons };
      if (image) {
        payload.image = { url: image };
        delete payload.text;
        payload.caption = text;
      }
      return await giftedBtns.sendInteractiveMessage(sock, chatId, payload, { quoted: msg });
    } catch (_) {
      // fall through
    }
  }

  if (image) {
    try {
      return await sock.sendMessage(chatId, { image: { url: image }, caption: text }, { quoted: msg });
    } catch (_) {
      // expired picture url: text only
    }
  }

  return sock.sendMessage(chatId, { text }, { quoted: msg });
}

/**
 * Metadata lookup. Goes through utils/newsletterMetadata so the binary payload
 * WhatsApp often answers with is decoded here, not by the installed library.
 */
async function fetchMetadata(sock, target) {
  let lastError = null;
  try {
    const meta = await fetchNewsletterMetadata(sock, target.type, target.key);
    if (meta?.id) return meta;
  } catch (error) {
    lastError = error;
  }

  // a channel id we already know sometimes works when the invite code does not
  if (target.type === 'invite') {
    try {
      const meta = await fetchNewsletterMetadata(sock, 'jid', normalizeNewsletterJid(target.key));
      if (meta?.id) return meta;
    } catch (_) {}
  }

  throw lastError || new Error('Newsletter not found');
}

module.exports = {
  name: 'newsletter',
  aliases: ['channel', 'channelinfo', 'cinfo', 'chinfo', 'nl'],
  category: 'owner',
  description: 'Show full metadata for a WhatsApp channel',
  usage: '.channelinfo <channel link | channel id | invite code>',
  ownerOnly: true,

  async execute(sock, msg, args, extra) {
    const chatId = extra?.from || msg.key.remoteJid;
    const prefix = database.getBotSetting('prefix') || '.';
    const reply = typeof extra?.reply === 'function'
      ? extra.reply
      : (text) => sock.sendMessage(chatId, { text }, { quoted: msg });

    const target = resolveTarget(msg, args);
    if (!target) {
      return reply(
        `┏━━『 📢 CHANNEL INFO 』━━\n` +
        `➥ Command    ➜ ${prefix}channelinfo <link|id>\n` +
        `➥ Aliases    ➜ ${prefix}cinfo · ${prefix}chinfo · ${prefix}channel · ${prefix}nl\n` +
        `➥ Usage      ➜ Name, followers, about, JID of a channel\n` +
        `➥ Example    ➜ ${prefix}cinfo https://whatsapp.com/channel/0029VbBzXBN2kNFoxm7LiG3Q\n` +
        `➥ Example    ➜ ${prefix}cinfo 120363419521878542\n` +
        `➥ Tip        ➜ Replying to a channel post also works\n` +
        `┗━━━━━━━━━━━━━━━━`
      );
    }

    try {
      if (typeof sock.sendMessage === 'function') {
        await sock.sendMessage(chatId, { react: { text: '📢', key: msg.key } }).catch(() => {});
      }

      const meta = await fetchMetadata(sock, target);
      return await sendCard(sock, chatId, msg, meta, buildCard(meta, prefix));
    } catch (error) {
      const message = String(error?.message || error || 'unknown error');
      if (/not found|item-not-found|404/i.test(message)) {
        return reply('❌ Newsletter not found — the link may be invalid or the channel no longer exists.');
      }
      return reply(`❌ Channel lookup failed\n\n${message}`);
    }
  },

  // exported for the panel harness
  buildCard,
  resolveTarget,
  getChannelInviteCode,
  fetchMetadata,
  formatCount,
  formatDate
};
