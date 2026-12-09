const {
  downloadContentFromMessage,
  downloadMediaMessage,
  extractUrlFromText,
  getUrlInfo,
} = require('@whiskeysockets/baileys');
const crypto = require('crypto');
const database = require('../../database');
const { PassThrough } = require('stream');
const ffmpeg = require('fluent-ffmpeg');
const ffmpegBinary = require('../../utils/media/ffmpegPath');
const { webp2png, webp2mp4 } = require('../../utils/media/webp2mp4');

try {
  const bin = typeof ffmpegBinary === 'function' ? ffmpegBinary() : ffmpegBinary;
  if (bin) ffmpeg.setFfmpegPath(bin);
} catch {
  // fall back to system ffmpeg
}

const PURPLE_COLOR = '#9C27B0';
const STATUS_BACKGROUND_COLORS = Object.freeze({
  purple: PURPLE_COLOR,
  blue: '#2196F3',
  navy: '#3F51B5',
  cyan: '#00BCD4',
  teal: '#009688',
  green: '#4CAF50',
  lime: '#8BC34A',
  yellow: '#FFC107',
  orange: '#FF9800',
  red: '#F44336',
  pink: '#E91E63',
  black: '#000000',
  white: '#FFFFFF',
});
const GROUP_SELECTION_TITLE = 'SWGC Group Selection';
const GROUPSTATUS_USAGE =
  'Usage:\n' +
  '• In a group: .swgc <caption> (or reply to media)\n' +
  '• Choose a background: .swgc --bg blue <caption>\n' +
  'Example: .swgc --bg teal Hello everyone!\n' +
  '🔗 URLs in text statuses include a link preview when WhatsApp provides metadata.';
const pendingGroupSelections = new Map();
const pendingMediaPreparations = new Map();

module.exports = {
  name: 'groupstatus',
  aliases: ['togstatus', 'swgc', 'xwgc', 'gs', 'gstatus'],
  description: 'Post text or quoted media as a WhatsApp group status',
  usage: 'In a group only: .swgc [--bg color] <caption> (or reply to media)',
  category: 'owner',
  ownerOnly: true,
  adminOnly: false,
  botAdminNeeded: false,

  isGroupSelectionMessage(text = '') {
    return String(text || '').includes(GROUP_SELECTION_TITLE);
  },

  handleGroupSelectionReply(sock, msg, number, extra = {}) {
    return handleGroupSelectionReply(sock, msg, number, extra);
  },

  async execute(sock, msg, args = [], extra = {}) {
    const from = extra.from || msg.key?.remoteJid;
    const isGroupChat = extra.isGroup === true || String(from || '').endsWith('@g.us');

    if (!isGroupChat) {
      return sendReply(sock, from, msg, '❌ This command can only be used in a group chat.');
    }

    try {
      const hasArguments = Array.isArray(args) && args.some(argument => String(argument || '').trim());
      const hasQuotedContent = !!extractContextInfo(msg)?.quotedMessage;
      if (!hasArguments && !hasQuotedContent) {
        return sendReply(sock, from, msg, GROUPSTATUS_USAGE);
      }

      const targetGroup = String(from || '').trim();
      const options = parseStatusOptions(args.join(' '));
      const { caption, backgroundColor } = options;

      if (!targetGroup || !/^[^\s@]+@g\.us$/.test(targetGroup)) {
        return sendReply(
          sock,
          from,
          msg,
          'Could not determine this group’s JID. Try the command again in the group.'
        );
      }

      if (typeof sock.sendGroupStatus !== 'function') {
        return sendReply(
          sock,
          from,
          msg,
          '❌ sock.sendGroupStatus is unavailable. Install the fixed junexbaileys package and restart the bot.'
        );
      }

      return await sendStatus(sock, msg, msg, from, targetGroup, caption, { backgroundColor });
    } catch (error) {
      console.error('[groupstatus] command error:', error);
      await sendReply(sock, from, msg, `❌ Group status failed: ${error.message || error}`);
    }
  },
};

function selectionKey(chatJid, senderJid) {
  return `${String(chatJid || '')}|${String(senderJid || '')}`;
}

async function startGroupSelection(sock, msg, args, extra, from) {
  const { caption, backgroundColor } = parseStatusOptions(args.join(' '));
  const contextInfo = extractContextInfo(msg);
  const quoted = contextInfo?.quotedMessage;

  if (!caption && !quoted) {
    return sendReply(
      sock,
      from,
      msg,
      '❌ Add a caption or reply to supported content, then use .swgc to choose a group.'
    );
  }

  if (typeof sock.sendGroupStatus !== 'function') {
    return sendReply(
      sock,
      from,
      msg,
      '❌ sock.sendGroupStatus is unavailable. Install the fixed junexbaileys package and restart the bot.'
    );
  }
  if (typeof sock.groupFetchAllParticipating !== 'function') {
    return sendReply(sock, from, msg, '❌ Could not retrieve the groups this bot has joined.');
  }

  const groupsObject = await sock.groupFetchAllParticipating();
  const groups = Object.values(groupsObject || {})
    .filter(group => group?.id && group.id.endsWith('@g.us'))
    .sort((a, b) => (a.subject || '').localeCompare(b.subject || ''));

  if (!groups.length) {
    return sendReply(sock, from, msg, '❌ The bot is not in any groups.');
  }

  const lines = groups.map((group, index) =>
    `*${index + 1}.* ${group.subject || '(no name)'}\n   ${group.id}`
  );
  const text = `📤 *${GROUP_SELECTION_TITLE}*\n\n` +
    `Reply with one or more group numbers to choose where to post. Separate numbers with commas or spaces (example: *1 2 3,4*).\n` +
    `You can reply to this same list again later with another number to post the same media to more groups.\n\n` +
    `For text statuses, choose a background with *--bg blue* or *--bg #33AAFF*. Colors: purple, blue, navy, cyan, teal, green, lime, yellow, orange, red, pink, black, white.\n\n` +
    `${lines.join('\n')}`;
  const prompt = await sock.sendMessage(from, { text }, { quoted: msg });
  const promptId = prompt?.key?.id;
  if (!promptId) throw new Error('Could not save the group-selection prompt. Please try again.');

  const sender = extra.sender || msg.key?.participant || msg.key?.remoteJid;
  const key = selectionKey(from, sender);

  const selection = {
    sourceMsg: msg,
    quotedMessage: quoted || null,
    sourceContextInfo: contextInfo || null,
    caption,
    backgroundColor,
    groups: groups.map(group => ({ id: group.id, subject: group.subject || '(no name)' })),
    promptId,
  };
  pendingGroupSelections.set(key, selection);
}

async function handleGroupSelectionReply(sock, msg, number, extra = {}) {
  const from = extra.from || msg.key?.remoteJid;
  const sender = extra.sender || msg.key?.participant || msg.key?.remoteJid;
  const authorized = extra.isOwner || extra.isSudo || extra.isMod || msg.key?.fromMe;
  if (!authorized) {
    return sendReply(sock, from, msg, '🔒 This command is restricted to bot owners and sudo users.');
  }

  const key = selectionKey(from, sender);
  const selection = pendingGroupSelections.get(key);
  if (!selection) {
    return sendReply(sock, from, msg, '❌ No pending SWGC group selection was found. Run .swgc again to get a fresh list.');
  }

  const contextInfo = extractContextInfo(msg);
  if (!contextInfo?.stanzaId || contextInfo.stanzaId !== selection.promptId) {
    return sendReply(sock, from, msg, '❌ Reply directly to the SWGC numbered group list to choose a group.');
  }

  const rawSelection = String(number || '').trim();
  const numberTokens = rawSelection.split(/[\s,]+/).filter(Boolean);
  const indexes = numberTokens.map(token => /^\d+$/.test(token) ? Number(token) - 1 : NaN);
  const uniqueIndexes = [...new Set(indexes)];
  if (
    !numberTokens.length ||
    uniqueIndexes.some(index => !Number.isInteger(index) || index < 0 || index >= selection.groups.length)
  ) {
    return sendReply(
      sock,
      from,
      msg,
      `❌ Choose one or more group numbers between 1 and ${selection.groups.length}, separated by commas or spaces.`
    );
  }

  if (selection.processing) {
    return sendReply(sock, from, msg, '⏳ This SWGC selection is already being posted. Please wait.');
  }
  selection.processing = true;
  const targetGroups = uniqueIndexes.map(index => selection.groups[index].id);

  try {
    const result = await sendStatus(sock, selection.sourceMsg, msg, from, targetGroups, selection.caption, {
      quotedMessage: selection.quotedMessage,
      contextInfo: selection.sourceContextInfo,
      backgroundColor: selection.backgroundColor,
    });
    selection.processing = false;
    if (result !== true && !result?.postedTo?.length) return result;
    const failedIds = result === true ? [] : result.failed || [];
    // Success is shown by the ✅ reaction only; reply with text just if some groups failed.
    if (failedIds.length) {
      return sendReply(sock, from, msg, `❌ Failed: ${failedIds.join(', ')}.`);
    }
    return true;
  } catch (error) {
    selection.processing = false;
    console.error('[groupstatus] selected-group post error:', error);
    return sendReply(
      sock,
      from,
      msg,
      `❌ Group status failed: ${error.message || error}\nYour group selection is still available; reply with the number(s) again to retry.`
    );
  }
}

async function sendStatus(sock, sourceMsg, reactionMsg, replyChat, targetGroup, caption, sourceContext = null) {
  if (typeof sock.sendGroupStatus !== 'function') {
    throw new Error('sock.sendGroupStatus is unavailable. Install the fixed junexbaileys package and restart the bot.');
  }
  const targetGroups = (Array.isArray(targetGroup) ? targetGroup : [targetGroup])
    .map(group => typeof group === 'string' ? group : group?.id)
    .filter(Boolean);
  if (!targetGroups.length || targetGroups.some(group => !/^[^\s@]+@g\.us$/.test(group))) {
    throw new Error('Could not determine a valid target group JID.');
  }

  const contextInfo = sourceContext?.contextInfo || extractContextInfo(sourceMsg);
  const quoted = sourceContext?.quotedMessage || contextInfo?.quotedMessage;
  const quotedMessage = quoted ? unwrapMessage(quoted) : null;
  const backgroundColor = sourceContext?.backgroundColor || PURPLE_COLOR;
  const payload = await makeStatusPayload(quotedMessage, caption, {
    sock,
    msg: sourceMsg,
    quoted,
    contextInfo,
    backgroundColor,
  });

  if (!payload) {
    return sendReply(
      sock,
      replyChat,
      reactionMsg,
      '❌ Add a caption or reply to supported text, image, video, audio, sticker, or document content.'
    );
  }

  const payloadWithPreview = await addLinkPreview(payload);
  const coloredPayload = payloadWithPreview.text
    ? { ...payloadWithPreview, backgroundColor }
    : payloadWithPreview;

  const postedTo = [];
  const failures = [];
  for (const groupId of targetGroups) {
    try {
      // Prepare/download/convert the media once, then reuse its bytes for every
      // selected group so a multi-group post does not lose the media payload.
      await sock.sendGroupStatus(groupId, { ...coloredPayload }, { backgroundColor });
      postedTo.push(groupId);
    } catch (error) {
      failures.push({ groupId, error });
    }
  }

  if (!postedTo.length) {
    throw failures[0]?.error || new Error('Could not post the group status.');
  }

  // The only reaction this command sends: success, once the status is posted.
  await react(sock, reactionMsg, '✅');
  if (Array.isArray(targetGroup)) {
    return { postedTo, failed: failures.map(({ groupId }) => groupId) };
  }
  return true;
}

// sendGroupStatus uses the message-content generator without Baileys' socket
// URL callback, so fetch metadata explicitly and attach it before posting.
async function addLinkPreview(payload) {
  if (typeof payload?.text !== 'string') return payload;

  const url = extractUrlFromText(payload.text);
  if (!url) return payload;

  try {
    const linkPreview = await getUrlInfo(url, {
      thumbnailWidth: 192,
      fetchOpts: { timeout: 5000 },
    });
    return linkPreview ? { ...payload, linkPreview } : payload;
  } catch (error) {
    console.warn('[groupstatus] link preview generation failed:', error.message || error);
    return payload;
  }
}

async function makeStatusPayload(quotedMessage, caption = '', context = {}) {
  if (!quotedMessage) {
    return caption ? { text: caption, backgroundColor: context.backgroundColor || PURPLE_COLOR } : null;
  }

  const message = unwrapMessage(quotedMessage);
  if (!message) return caption ? { text: caption, backgroundColor: context.backgroundColor || PURPLE_COLOR } : null;

  const text = message.conversation || message.extendedTextMessage?.text || '';

  if (message.imageMessage) {
    return {
      image: await getOrPrepareMedia(context, message.imageMessage, 'image', () =>
        downloadMedia(message.imageMessage, 'image')),
      caption: mergeCaptions(message.imageMessage.caption || text, caption),
    };
  }

  if (message.videoMessage) {
    return {
      video: await getOrPrepareMedia(context, message.videoMessage, 'video', () =>
        downloadMedia(message.videoMessage, 'video')),
      caption: mergeCaptions(message.videoMessage.caption || text, caption),
      gifPlayback: !!message.videoMessage.gifPlayback,
    };
  }

  if (message.stickerMessage) {
    // WhatsApp often omits isAnimated on animated stickers (e.g. from packs).
    // Animated → MP4; static → PNG. If the PNG path fails, retry as animated.
    const animatedPayload = async () => ({
      video: await getOrPrepareMedia(context, message.stickerMessage, 'sticker-video', async () =>
        convertStickerToMp4(await downloadQuotedSticker(context))),
      mimetype: 'video/mp4',
      gifPlayback: true,
      caption: caption || '',
    });

    if (message.stickerMessage.isAnimated === true) {
      return animatedPayload();
    }

    try {
      return {
        image: await getOrPrepareMedia(context, message.stickerMessage, 'sticker-image', async () =>
          convertStickerToPng(await downloadQuotedSticker(context))),
        mimetype: 'image/png',
        caption: caption || '',
      };
    } catch (error) {
      console.warn('[groupstatus] static sticker conversion failed, trying animated:', error.message || error);
      return animatedPayload();
    }
  }

  if (message.audioMessage) {
    const voiceNote = await getOrPrepareMedia(context, message.audioMessage, 'audio-voice-note', async () => {
      const buffer = await downloadMedia(message.audioMessage, 'audio');
      try {
        return await toVN(buffer);
      } catch {
        return buffer;
      }
    });
    return {
      audio: voiceNote,
      mimetype: 'audio/ogg; codecs=opus',
      ptt: true,
    };
  }

  if (message.documentMessage) {
    return {
      document: await getOrPrepareMedia(context, message.documentMessage, 'document', () =>
        downloadMedia(message.documentMessage, 'document')),
      mimetype: message.documentMessage.mimetype || 'application/octet-stream',
      fileName: message.documentMessage.fileName || 'file',
      caption: mergeCaptions(message.documentMessage.caption || text, caption),
    };
  }

  if (text) return { text: caption || text, backgroundColor: context.backgroundColor || PURPLE_COLOR };

  return caption ? { text: caption, backgroundColor: context.backgroundColor || PURPLE_COLOR } : null;
}

function parseStatusOptions(rawCaption = '') {
  let caption = String(rawCaption || '').trim();
  let backgroundColor = PURPLE_COLOR;
  const match = caption.match(/(?:^|\s)--(?:bg|color)(?:=|\s+)(\S+)/i);
  if (!match) return { caption, backgroundColor };

  const requestedColor = match[1].toLowerCase();
  backgroundColor = STATUS_BACKGROUND_COLORS[requestedColor] || normalizeHexColor(match[1]);
  if (!backgroundColor) {
    throw new Error(`Unsupported background color "${match[1]}". Use a named color or a hex color such as #33AAFF.`);
  }
  caption = `${caption.slice(0, match.index)} ${caption.slice(match.index + match[0].length)}`.trim();
  return { caption, backgroundColor };
}

function normalizeHexColor(value) {
  const color = String(value || '').trim();
  if (/^#[0-9a-f]{6}$/i.test(color)) return color.toUpperCase();
  if (/^#[0-9a-f]{3}$/i.test(color)) {
    return `#${color.slice(1).split('').map(character => character + character).join('')}`.toUpperCase();
  }
  return null;
}

function groupStatusMediaCacheKey(context, mediaMessage, mediaType) {
  const contextInfo = context?.contextInfo;
  const chatId = context?.msg?.key?.remoteJid;
  const messageId = contextInfo?.stanzaId;
  if (!chatId || !messageId) return null;
  const fileHash = mediaMessage?.fileSha256
    ? (Buffer.isBuffer(mediaMessage.fileSha256) || mediaMessage.fileSha256 instanceof Uint8Array
      ? Buffer.from(mediaMessage.fileSha256).toString('base64')
      : String(mediaMessage.fileSha256))
    : '';
  const identity = [
    chatId,
    messageId,
    contextInfo?.participant || '',
    mediaType,
    fileHash,
    String(mediaMessage?.fileLength || ''),
  ].join('\u0000');
  return crypto.createHash('sha256').update(identity).digest('hex');
}

async function getOrPrepareMedia(context, mediaMessage, mediaType, prepare) {
  const cacheKey = groupStatusMediaCacheKey(context, mediaMessage, mediaType);
  if (!cacheKey) return prepare();

  try {
    const cached = database.getGroupStatusMediaCache(cacheKey);
    if (cached?.length) return cached;
  } catch (error) {
    console.warn(`[groupstatus] media cache read failed: ${error.message || error}`);
  }

  const inFlight = pendingMediaPreparations.get(cacheKey);
  if (inFlight) return inFlight;

  const preparation = (async () => {
    const buffer = await prepare();
    if (Buffer.isBuffer(buffer) && buffer.length) {
      try {
        database.saveGroupStatusMediaCache(cacheKey, mediaType, buffer);
      } catch (error) {
        console.warn(`[groupstatus] media cache write failed: ${error.message || error}`);
      }
    }
    return buffer;
  })();
  pendingMediaPreparations.set(cacheKey, preparation);
  try {
    return await preparation;
  } finally {
    if (pendingMediaPreparations.get(cacheKey) === preparation) {
      pendingMediaPreparations.delete(cacheKey);
    }
  }
}

async function downloadQuotedSticker({ sock, msg, quoted, contextInfo }) {
  if (!quoted || !contextInfo?.stanzaId) {
    throw new Error('Could not find the quoted sticker message to download');
  }

  const targetMessage = {
    key: {
      remoteJid: msg.key.remoteJid,
      fromMe: false,
      id: contextInfo.stanzaId,
      participant: contextInfo.participant,
    },
    message: quoted,
  };
  const buffer = await downloadMediaMessage(
    targetMessage,
    'buffer',
    {},
    { logger: undefined, reuploadRequest: sock.updateMediaMessage },
  );
  if (!buffer || buffer.length === 0) throw new Error('Sticker download returned empty media');
  return buffer;
}

async function convertStickerToPng(buffer) {
  try {
    const png = await webp2png(buffer);
    if (!Buffer.isBuffer(png) || png.length < 8 || png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') {
      throw new Error('Converter did not return a valid PNG');
    }
    return png;
  } catch (error) {
    throw new Error(`Sticker to image conversion failed: ${error.message || error}`);
  }
}

async function convertStickerToMp4(buffer) {
  try {
    const mp4 = await webp2mp4(buffer);
    if (!Buffer.isBuffer(mp4) || mp4.length === 0) {
      throw new Error('Converter returned an empty MP4');
    }
    return mp4;
  } catch (error) {
    throw new Error(`Animated sticker to video conversion failed: ${error.message || error}`);
  }
}

function mergeCaptions(mediaCaption, commandCaption) {
  const original = String(mediaCaption || '').trim();
  const added = String(commandCaption || '').trim();

  if (!original) return added;
  if (!added || added === original) return original;
  return `${original}\n${added}`;
}

const MESSAGE_CONTENT_KEYS = [
  'conversation', 'extendedTextMessage', 'imageMessage', 'videoMessage',
  'audioMessage', 'documentMessage', 'stickerMessage', 'contactMessage',
  'contactsArrayMessage', 'locationMessage', 'liveLocationMessage',
  'buttonsMessage', 'buttonsResponseMessage', 'listMessage', 'templateMessage',
  'interactiveMessage', 'pollCreationMessage', 'pollCreationMessageV2',
  'pollCreationMessageV3', 'reactionMessage',
];

const MESSAGE_WRAPPER_KEYS = [
  'ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2',
  'viewOnceMessageV2Extension', 'documentWithCaptionMessage', 'editedMessage',
];

function unwrapMessage(message) {
  let current = message;
  for (let depth = 0; current && depth < 6; depth++) {
    const wrapperKey = MESSAGE_WRAPPER_KEYS.find(key => current[key]?.message);
    if (!wrapperKey) break;
    current = current[wrapperKey].message;
  }
  return current || null;
}

function extractContextInfo(msg) {
  const message = unwrapMessage(msg?.message);
  if (!message) return null;
  for (const key of MESSAGE_CONTENT_KEYS) {
    const contextInfo = message[key]?.contextInfo;
    if (contextInfo) return contextInfo;
  }
  return null;
}

async function downloadMedia(mediaMessage, type) {
  const stream = await downloadContentFromMessage(mediaMessage, type);
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  const buffer = Buffer.concat(chunks);
  if (!buffer.length) throw new Error(`Downloaded ${type} media is empty`);
  return buffer;
}

function toVN(buffer) {
  return new Promise((resolve, reject) => {
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks = [];
    output.on('data', chunk => chunks.push(chunk));
    ffmpeg(input)
      .noVideo()
      .audioCodec('libopus')
      .audioChannels(1)
      .audioFrequency(48000)
      .audioBitrate('64k')
      .format('ogg')
      .on('error', reject)
      .on('end', () => {
        const result = Buffer.concat(chunks);
        if (!result.length) return reject(new Error('Voice note conversion produced no data'));
        resolve(result);
      })
      .pipe(output, { end: true });
    input.on('error', () => {});
    input.end(buffer);
  });
}

async function sendReply(sock, from, msg, text) {
  return sock.sendMessage(from, { text }, { quoted: msg });
}

async function react(sock, msg, emoji) {
  try {
    await sock.sendMessage(msg.key.remoteJid, { react: { text: emoji, key: msg.key } });
  } catch (error) {
    console.warn('[groupstatus] reaction failed:', error.message || error);
  }
}
