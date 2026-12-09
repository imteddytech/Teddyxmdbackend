'use strict';

const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const fs = require('fs/promises');
const webp = require('node-webpmux');
const { downloadMediaMessage, normalizeMessageContent } = require('@whiskeysockets/baileys');
const ffmpegPath = require('../../utils/media/ffmpegPath');
const { createTempFilePath, deleteTempFile } = require('../../utils/runtime/tempManager');
const database = require('../../database');

const run = promisify(execFile);
const MAX_INPUT_BYTES = 50 * 1024 * 1024;
const MAX_STICKER_BYTES = 1024 * 1024;
const MAX_AUDIO_SECONDS = 10; // JuneX Baileys rejects sound stickers over 10 seconds.
const STICKER_SIZE = 512;
const SESSION_TTL_MS = 60 * 1000;
const MAX_SESSIONS = 80;
const SCALE = `scale=${STICKER_SIZE}:${STICKER_SIZE}:force_original_aspect_ratio=decrease,format=rgba,pad=${STICKER_SIZE}:${STICKER_SIZE}:(ow-iw)/2:(oh-ih)/2:color=#00000000,setsar=1`;
const sessions = globalThis.__juneStickerAudioSessions || (globalThis.__juneStickerAudioSessions = new Map());

// Boxed panel. Only the left edge is closed so it never misaligns in WhatsApp's proportional font.
const BOX_TOP = '╭━━━━━━━━━━━━━━━━━━━━';
const BOX_MID = '┣━━━━━━━━━━━━━━━━━━━━';
const BOX_BOT = '╰━━━━━━━━━━━━━━━━━━━━';

function panel(title, lines = []) {
  const body = Array.isArray(lines) ? lines : [lines];
  return [
    BOX_TOP,
    `┃ ${title}`,
    BOX_MID,
    ...body.map((line) => `┃ ${line}`),
    BOX_BOT,
  ].join('\n');
}

function clearSession(key) {
  const session = sessions.get(key);
  if (session?.timer) clearTimeout(session.timer);
  sessions.delete(key);
}

function pruneSessions() {
  const now = Date.now();
  for (const [key, session] of sessions) {
    if (session.expiresAt <= now) clearSession(key);
  }
  while (sessions.size >= MAX_SESSIONS) {
    const oldestKey = sessions.keys().next().value;
    if (!oldestKey) break;
    clearSession(oldestKey);
  }
}

function setSession(key, session, sock, chat, msg) {
  clearSession(key);
  pruneSessions();
  session.expiresAt = Date.now() + SESSION_TTL_MS;
  session.timer = setTimeout(() => {
    if (sessions.get(key) !== session) return;
    sessions.delete(key);
    sock.sendMessage(chat, {
      text: panel('◷ *SESSION EXPIRED*', [
        '✘ Your sound-sticker session timed out.',
        '➤ Send the image or sticker again to start over.',
      ])
    }, { quoted: msg }).catch(() => {});
  }, SESSION_TTL_MS);
  session.timer.unref?.();
  sessions.set(key, session);
}

function normalizeContent(message) {
  return normalizeMessageContent(message) || message || {};
}

function getQuotedContext(msg) {
  const content = normalizeContent(msg.message);
  for (const value of Object.values(content)) {
    const context = value?.contextInfo;
    if (context?.quotedMessage) return context;
  }
  return null;
}

function mediaKind(content) {
  const normalized = normalizeContent(content);
  for (const [type, kind] of [
    ['stickerMessage', 'sticker'],
    ['imageMessage', 'image'],
    ['videoMessage', 'video'],
    ['audioMessage', 'audio'],
    ['documentMessage', 'document'],
  ]) {
    const media = normalized[type];
    if (!media) continue;
    if (kind !== 'document') return { kind, media };
    const mime = String(media.mimetype || '').toLowerCase();
    if (mime.startsWith('image/')) return { kind: 'image', media };
    if (mime.startsWith('video/')) return { kind: 'video', media };
    if (mime.startsWith('audio/')) return { kind: 'audio', media };
  }
  return null;
}

function getMediaTarget(sock, msg) {
  const direct = mediaKind(msg.message);
  if (direct) return { ...direct, target: msg };

  const context = getQuotedContext(msg);
  if (!context?.quotedMessage) return null;
  const quoted = mediaKind(context.quotedMessage);
  if (!quoted) return null;

  const target = {
    key: {
      remoteJid: msg.key.remoteJid,
      id: context.stanzaId,
      participant: context.participant,
      remoteJidAlt: msg.key.remoteJidAlt,
    },
    message: context.quotedMessage,
  };
  return { ...quoted, target };
}

async function downloadMedia(sock, target) {
  const data = await downloadMediaMessage(
    target,
    'buffer',
    {},
    { logger: sock.logger || undefined, reuploadRequest: sock.updateMediaMessage }
  );
  if (!Buffer.isBuffer(data) || data.length === 0) throw new Error('WhatsApp returned empty media. Try forwarding or re-sending it.');
  if (data.length > MAX_INPUT_BYTES) {
    throw new Error(`Media is too large (${(data.length / 1024 / 1024).toFixed(1)} MB). The limit is 50 MB.`);
  }
  return data;
}

function tempPath(prefix, extension) {
  return createTempFilePath(prefix, extension);
}

async function transcode(input, inputExt, outputExt, args, prefix) {
  const inputPath = tempPath(prefix, inputExt);
  const outputPath = tempPath(prefix, outputExt);
  try {
    await fs.writeFile(inputPath, input);
    let result;
    try {
      result = await run(ffmpegPath(), ['-hide_banner', '-loglevel', 'error', '-y', '-i', inputPath, ...args, outputPath], {
        timeout: 120000,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      });
    } catch (error) {
      const details = String(error?.stderr || error?.message || 'ffmpeg failed').trim().split(/\r?\n/, 1)[0];
      throw new Error(details.slice(0, 220));
    }
    const data = await fs.readFile(outputPath);
    if (!data.length) throw new Error('FFmpeg produced an empty media file.');
    return { data, stdout: result.stdout || '', stderr: result.stderr || '' };
  } finally {
    deleteTempFile(inputPath);
    deleteTempFile(outputPath);
  }
}

async function imageToWebp(input) {
  for (const quality of [80, 60, 40]) {
    const result = await transcode(input, 'img', 'webp', [
      '-frames:v', '1', '-vf', SCALE, '-c:v', 'libwebp', '-lossless', '0',
      '-q:v', String(quality), '-compression_level', '6', '-an',
    ], 'stickeraudio-image');
    await assertStickerDimensions(result.data);
    if (result.data.length <= MAX_STICKER_BYTES) return result.data;
  }
  throw new Error('The image is too detailed for a WhatsApp sticker. Try a smaller image.');
}

async function videoToWebp(input) {
  let last;
  for (const [fps, quality] of [[10, 45], [8, 36], [6, 25], [5, 16]]) {
    last = await transcode(input, 'mp4', 'webp', [
      '-t', String(MAX_AUDIO_SECONDS), '-map', '0:v:0', '-vf', `fps=${fps},${SCALE}`,
      '-c:v', 'libwebp', '-lossless', '0', '-compression_level', '6',
      '-q:v', String(quality), '-loop', '0', '-an',
    ], 'stickeraudio-video');
    await assertStickerDimensions(last.data);
    if (last.data.length <= MAX_STICKER_BYTES) return last.data;
  }
  throw new Error('This video is too detailed for a WhatsApp sticker. Try a shorter or simpler clip.');
}

async function assertStickerDimensions(buffer) {
  const image = new webp.Image();
  await image.load(buffer);
  if (image.width !== STICKER_SIZE || image.height !== STICKER_SIZE) {
    throw new Error(`Audio sticker encoder produced ${image.width}x${image.height}; expected ${STICKER_SIZE}x${STICKER_SIZE}.`);
  }
  return true;
}

function getInputExtension(kind, mime) {
  if (kind === 'video') return 'mp4';
  if (kind === 'sticker') return 'webp';
  const subtype = String(mime || '').toLowerCase().split('/')[1]?.split(';')[0] || '';
  const known = { jpeg: 'jpg', '3gpp': '3gp', 'x-m4a': 'm4a', 'mpeg': 'mp3', 'ogg': 'ogg', 'webm': 'webm', 'wav': 'wav', 'mp4': 'm4a', 'png': 'png' };
  return known[subtype] || (kind === 'image' ? 'jpg' : 'bin');
}

async function audioToOgg(input, kind, mime, fallbackSeconds = 0) {
  const result = await transcode(input, getInputExtension(kind, mime), 'ogg', [
    '-map', '0:a:0', '-vn', '-t', String(MAX_AUDIO_SECONDS),
    '-af', 'aresample=48000:async=1:first_pts=0', '-c:a', 'libopus', '-b:a', '48k',
    '-vbr', 'on', '-compression_level', '10', '-ac', '1', '-ar', '48000',
    '-avoid_negative_ts', 'make_zero', '-f', 'ogg', '-progress', 'pipe:1', '-nostats',
  ], 'stickeraudio-audio');
  if (result.data.length < 200) throw new Error('Audio is empty or too short.');

  const times = [...result.stdout.matchAll(/out_time_us=(\d+)/g)];
  const parsed = times.length ? Number(times[times.length - 1][1]) / 1_000_000 : 0;
  const measured = Number.isFinite(parsed) && parsed > 0 ? parsed : Number(fallbackSeconds || 0);
  const seconds = Math.max(1, Math.min(MAX_AUDIO_SECONDS, Math.round(measured || MAX_AUDIO_SECONDS)));
  return { data: result.data, seconds };
}

async function addStickerExif(buffer, packname, author) {
  const image = new webp.Image();
  await image.load(buffer);
  const metadata = {
    'sticker-pack-id': crypto.randomBytes(16).toString('hex'),
    'sticker-pack-name': packname,
    'sticker-pack-publisher': author,
    emojis: ['🎵'],
  };
  const header = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x16, 0x00, 0x00, 0x00,
  ]);
  const body = Buffer.from(JSON.stringify(metadata), 'utf8');
  const exif = Buffer.concat([header, body]);
  exif.writeUIntLE(body.length, 14, 4);
  image.exif = exif;
  return image.save(null);
}

function parseStickerMetadata(args) {
  const defaults = database.getBotSetting('packname') || 'TEDDY-XMD-ULTRA';
  const defaultAuthor = database.getBotSetting('author') || '';
  const [pack, author] = String(args || '').split('|').map((part) => part.trim());
  return { packname: pack || defaults, author: author || defaultAuthor };
}

async function sendAudioSticker(sock, chat, sticker, audio, seconds, quoted) {
  // JuneX Baileys handles the audioStickerMessage protobuf envelope natively.
  await sock.sendMessage(chat, {
    audioSticker: {
      sticker,
      audio,
      seconds,
      emojis: '🎵',
    },
  }, { quoted });
}

module.exports = {
  name: 'stickeraudio',
  // NOTE: 'asticker' deliberately absent — admin/autosticker.js owns it (admin/
  // loads first, so claiming it here only produced a 'duplicate alias' warning
  // at every boot and never worked). 'as' and 'stka' are this command's short forms.
  aliases: ['soundsticker', 'audiosticker', 'stickervid', 'as', 'stka'],
  description: 'Create a WhatsApp sound sticker from a video, or pair an image/sticker with audio.',
  usage: '.stickeraudio (send/reply to a video, image, or sticker; for still images, reply with audio next)',
  category: 'general',
  async execute(sock, msg, args, extra) {
    const chat = extra.from || msg.key.remoteJid;
    const sender = extra.sender || msg.key.participant || msg.key.remoteJid;
    const sessionKey = `${chat}:${sender}`;
    const argument = (args || []).join(' ').trim();
    const active = sessions.get(sessionKey);
    const reply = (text) => extra.reply(text);
    const react = (emoji) => extra.react?.(emoji);
    const p = extra.prefix || '.';

    try {
      if (/^(cancel|batal)$/i.test(argument)) {
        if (!active) {
          return reply(panel('✘ *NO ACTIVE SESSION*', [
            '➤ There is no sound-sticker session to cancel.',
          ]));
        }
        clearSession(sessionKey);
        return reply(panel('✔ *SESSION CANCELLED*', [
          '➤ Your sound-sticker session was cleared.',
          `➤ Start again with *${p}stickeraudio*`,
        ]));
      }

      const media = getMediaTarget(sock, msg);
      if (!media) {
        if (active) {
          return reply(panel('✦ *STICKER READY*', [
            `➤ Reply to an audio / voice note with *${p}stickeraudio*`,
            '◷ Time limit: 60 seconds',
            `✘ Cancel: *${p}stickeraudio cancel*`,
          ]));
        }
        return reply(panel('◈ *SOUND STICKER*', [
          `➤ *Video* : reply with *${p}stickeraudio*`,
          '➤ *Image / Sticker* : use the command on it,',
          `   then reply to an audio / voice note with *${p}stickeraudio*`,
          `◷ Audio limit: ${MAX_AUDIO_SECONDS} seconds`,
          '• Pack info: *Pack name|Author*',
          `✘ Cancel: *${p}stickeraudio cancel*`,
        ]));
      }

      if (active && (media.kind === 'audio' || media.kind === 'video')) {
        await react('⏳');
        const input = await downloadMedia(sock, media.target);
        const encoded = await audioToOgg(input, media.kind, media.media.mimetype, media.media.seconds);
        await sendAudioSticker(sock, chat, active.sticker, encoded.data, encoded.seconds, msg);
        clearSession(sessionKey);
        await react('✅');
        return;
      }

      if (media.kind === 'audio') {
        return reply(panel('✘ *START WITH A VISUAL*', [
          `➤ Use a video, image, or sticker first with *${p}stickeraudio*`,
          '➤ Then reply with your audio.',
        ]));
      }

      if (!['image', 'sticker', 'video'].includes(media.kind)) {
        return reply(panel('✘ *UNSUPPORTED MEDIA*', [
          '➤ Supported: image, video, sticker, audio, voice note.',
        ]));
      }

      await react('⏳');
      const input = await downloadMedia(sock, media.target);
      let sticker;
      if (media.kind === 'video') {
        sticker = await videoToWebp(input);
      } else if (media.kind === 'image') {
        sticker = await imageToWebp(input);
      } else {
        sticker = input;
      }
      const metadata = parseStickerMetadata(argument);
      sticker = await addStickerExif(sticker, metadata.packname, metadata.author);
      if (sticker.length > MAX_STICKER_BYTES) {
        throw new Error('The resulting sticker is larger than 1 MB. Try a smaller or shorter source.');
      }

      if (media.kind === 'video') {
        try {
          const encoded = await audioToOgg(input, 'video', media.media.mimetype, media.media.seconds);
          await sendAudioSticker(sock, chat, sticker, encoded.data, encoded.seconds, msg);
          clearSession(sessionKey);
          await react('✅');
          return;
        } catch (error) {
          // A silent video is still a useful sticker: stage it for a separate audio reply.
          if (!/audio|stream|map|output file|empty|too short|invalid data|could not find/i.test(error.message)) throw error;
        }
      }

      const session = { sticker, packname: metadata.packname, author: metadata.author, timer: null, expiresAt: 0 };
      setSession(sessionKey, session, sock, chat, msg);
      await react('🖼️');
      return reply(panel('✦ *STICKER READY*', [
        `➤ Now reply to an audio / voice note with *${p}stickeraudio*`,
        '◷ Time limit: 60 seconds',
        `• Audio trimmed to ${MAX_AUDIO_SECONDS} seconds`,
        `✘ Cancel: *${p}stickeraudio cancel*`,
      ]));
    } catch (error) {
      console.error('[stickeraudio] command failed:', error.message);
      await react('❌');
      const reason = String(error.message || error).split(/\r?\n/, 1)[0].slice(0, 200);
      return reply(panel('✘ *FAILED*', [
        '➤ Could not create the sound sticker.',
        `➤ *Reason:* ${reason}`,
      ]));
    }
  },
  helpers: {
    audioToOgg,
    addStickerExif,
    parseStickerMetadata,
    sendAudioSticker,
  },
};
