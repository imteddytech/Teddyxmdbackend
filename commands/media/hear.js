'use strict';

const axios = require('axios');
const { downloadContentFromMessage } = require('@whiskeysockets/baileys');

const GROQ_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';
const GROQ_MODEL = 'whisper-large-v3-turbo';
const MAX_AUDIO_BYTES = 20 * 1024 * 1024;
const FOOTER = '> hear  ALICIAH | CASPER TECH';
const WRAPPERS = [
    'ephemeralMessage',
    'viewOnceMessage',
    'viewOnceMessageV2',
    'viewOnceMessageV2Extension',
    'documentWithCaptionMessage',
];

function unwrap(message) {
    let current = message || {};
    for (let depth = 0; depth < 8; depth++) {
        const wrapper = WRAPPERS.find((key) => current[key]?.message);
        if (!wrapper) break;
        current = current[wrapper].message;
    }
    return current;
}

function findAudio(message) {
    const content = unwrap(message);
    if (content.audioMessage) {
        return { media: content.audioMessage, downloadType: 'audio' };
    }
    if (content.documentMessage?.mimetype?.toLowerCase().startsWith('audio/')) {
        return { media: content.documentMessage, downloadType: 'document' };
    }
    return null;
}

function classifyFromMetadata(media) {
    if (media?.ptt) return 'voice-note';
    const mime = String(media?.mimetype || '').toLowerCase();
    if (mime.startsWith('audio/mpeg') || mime.startsWith('audio/mp4') ||
        mime.includes('m4a') || mime.includes('aac') || mime.includes('x-ms-wma')) {
        return 'song';
    }
    if (mime.includes('wav') || mime.includes('flac')) return 'speech';
    return 'voice-note';
}

async function downloadAudio(media, downloadType) {
    const stream = await downloadContentFromMessage(media, downloadType);
    const chunks = [];
    let total = 0;
    for await (const chunk of stream) {
        total += chunk.length;
        if (total > MAX_AUDIO_BYTES) {
            throw new Error('Audio exceeds the 20 MB processing limit.');
        }
        chunks.push(Buffer.from(chunk));
    }
    if (!total) throw new Error('No audio data was received.');
    return Buffer.concat(chunks, total);
}

async function transcribeAudio(buffer, mimetype, apiKey) {
    const mime = mimetype || 'audio/ogg';
    const ext = mime.toLowerCase().includes('mpeg') ? 'mp3'
        : mime.toLowerCase().includes('mp4') || mime.toLowerCase().includes('m4a') ? 'm4a'
            : 'ogg';
    const form = new FormData();
    form.append('file', new Blob([buffer], { type: mime }), `audio.${ext}`);
    form.append('model', GROQ_MODEL);

    const response = await axios.post(GROQ_URL, form, {
        headers: { Authorization: `Bearer ${apiKey}` },
        timeout: 120000,
        maxBodyLength: MAX_AUDIO_BYTES + 1024 * 1024,
    });
    return String(response.data?.text || '').trim();
}

module.exports = {
    name: 'hear',
    aliases: ['listen', 'transcribe'],
    category: 'media',
    description: 'Transcribe attached or replied-to audio and distinguish likely songs from speech',
    usage: '.hear (attach or reply to a voice note/audio file)',

    async execute(sock, msg, args, extra) {
        const { from, prefix = '.', reply, react } = extra;
        const respond = typeof reply === 'function'
            ? reply
            : (text) => sock.sendMessage(from || msg.key?.remoteJid, { text }, { quoted: msg });
        const chatId = from || msg.key?.remoteJid;
        const apiKey = process.env.GROQ_API_KEY;

        if (!apiKey) {
            return respond(`🎧 *Hear is not set up yet:* audio transcription requires a Groq API key. Set GROQ_API_KEY in the bot environment, then restart the bot. Get a key at console.groq.com.\n\n${FOOTER}`);
        }

        const ownAudio = findAudio(msg.message);
        const outer = unwrap(msg.message);
        const contextInfo = outer.extendedTextMessage?.contextInfo ||
            outer.imageMessage?.contextInfo || outer.videoMessage?.contextInfo ||
            outer.documentMessage?.contextInfo || outer.audioMessage?.contextInfo;
        const quotedAudio = findAudio(contextInfo?.quotedMessage);
        const selected = ownAudio || quotedAudio;

        if (!selected) {
            return respond(`🎧 *Hear*\n\n📝 *Usage:* Attach an audio file or reply to a voice note/audio file with:\n\`${prefix}hear\`\n\nI transcribe speech and lyrics, and use audio metadata to distinguish likely songs from voice notes. A separate "send audio, then ask" history lookup is unavailable here.\n\n${FOOTER}`);
        }

        try {
            if (typeof react === 'function') await react('🎧');
            else await sock.sendMessage(chatId, { react: { text: '🎧', key: msg.key } }).catch(() => {});

            const buffer = await downloadAudio(selected.media, selected.downloadType);
            const type = classifyFromMetadata(selected.media);
            const transcript = await transcribeAudio(buffer, selected.media.mimetype, apiKey);

            if (typeof react === 'function') await react('✅');
            else await sock.sendMessage(chatId, { react: { text: '✅', key: msg.key } }).catch(() => {});

            if (type === 'song') {
                if (transcript) {
                    return respond(`🎵 *That sounds like a song.*\n\n🎤 *Lyrics:*\n"${transcript}"\n\n${FOOTER}`);
                }
                return respond(`🎵 *That sounds like a song, not a voice note.*\n\nI couldn't catch any lyrics; it may be instrumental.\n\n${FOOTER}`);
            }

            const label = type === 'voice-note' ? 'Voice note' : 'Audio';
            if (!transcript) {
                return respond(`🎧 *${label}:* I heard it but could not make out the words. Try sending it again, more clearly.\n\n${FOOTER}`);
            }
            return respond(`🎧 *${label}:*\n\n"${transcript}"\n\n${FOOTER}`);
        } catch (error) {
            if (typeof react === 'function') {
                try { await react('❌'); } catch (_) {}
            }
            else await sock.sendMessage(chatId, { react: { text: '❌', key: msg.key } }).catch(() => {});
            const message = error?.message === 'Audio exceeds the 20 MB processing limit.'
                ? error.message
                : 'I could not process that audio. Please try again with a shorter, supported audio file.';
            return respond(`❌ *Hear failed:* ${message}\n\n${FOOTER}`);
        }
    },
};
