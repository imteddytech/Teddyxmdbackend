'use strict';

const axios = require('axios');
const dns = require('dns').promises;
const https = require('https');

const API_URL = 'https://apis.xcasper.space/api/scriptures/bible-audio';
const API_HOST = 'apis.xcasper.space';
const MAX_API_BYTES = 2 * 1024 * 1024;
const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const AUDIO_TIMEOUT_MS = 30000;

function isPublicIPv4(address) {
    const parts = address.split('.').map(Number);
    if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return false;
    const [a, b, c] = parts;
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 192 && b === 0 && c === 0) return false;
    if (a === 192 && b === 0 && c === 2) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
    if (a === 198 && b === 51 && c === 100) return false;
    if (a === 203 && b === 0 && c === 113) return false;
    return true;
}

async function fetchAudioBuffer(audioUrl) {
    let parsed;
    try {
        parsed = new URL(audioUrl);
    } catch {
        throw new Error('The audio provider returned an invalid URL.');
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password ||
        (parsed.port && parsed.port !== '443') || !parsed.hostname) {
        throw new Error('The audio provider returned an unsafe URL.');
    }

    let records;
    try {
        records = await dns.lookup(parsed.hostname, { all: true, verbatim: true });
    } catch {
        throw new Error('Could not resolve the audio host.');
    }
    if (!records.length || records.some(record => record.family !== 4 || !isPublicIPv4(record.address))) {
        throw new Error('The audio host did not resolve to a permitted public address.');
    }

    // Pin the validated public address so DNS changes cannot redirect the request.
    const address = records[0].address;
    const agent = new https.Agent({
        lookup(_hostname, _options, callback) {
            callback(null, address, 4);
        },
    });

    try {
        const response = await axios.get(parsed.href, {
            responseType: 'arraybuffer',
            timeout: AUDIO_TIMEOUT_MS,
            maxRedirects: 0,
            maxContentLength: MAX_AUDIO_BYTES,
            maxBodyLength: MAX_AUDIO_BYTES,
            httpsAgent: agent,
            validateStatus: status => status >= 200 && status < 300,
        });
        const contentType = String(response.headers['content-type'] || '').toLowerCase();
        if (!(contentType.startsWith('audio/') || contentType.startsWith('application/octet-stream'))) {
            throw new Error('The audio provider returned a non-audio response.');
        }
        const buffer = Buffer.from(response.data);
        if (!buffer.length || buffer.length > MAX_AUDIO_BYTES) {
            throw new Error('The audio response was empty or too large.');
        }
        return buffer;
    } finally {
        agent.destroy();
    }
}

module.exports = {
    name: 'bibleaudio',
    aliases: ['bibleplay', 'biblelisten', 'scriptureaudio'],
    category: 'religeon',
    description: 'Fetch Bible chapter text and audio',
    usage: '.bibleaudio <book> <chapter>',

    async execute(sock, msg, args, extra) {
        const from = extra?.from || msg?.key?.remoteJid;
        const reply = async text => {
            if (typeof extra?.reply === 'function') return extra.reply(text);
            if (from) return sock.sendMessage(from, { text }, { quoted: msg });
        };
        const parts = Array.isArray(args) ? args.map(value => String(value)) : [];
        const chapter = parts.pop();
        const book = parts.join(' ').trim();
        const prefix = extra?.prefix || '.';

        if (!book || !chapter || !/^\d{1,3}$/.test(chapter) || Number(chapter) < 1) {
            return reply(
                `🎧 *Bible Audio — Listen to Scripture*\n\n` +
                `Usage: ${prefix}bibleaudio <book> <chapter>\n` +
                `Examples: ${prefix}bibleaudio John 3, ${prefix}bibleaudio Psalms 23, ` +
                `${prefix}bibleaudio Song of Solomon 2`
            );
        }
        if (book.length > 80 || !from) return reply('❌ Please provide a valid Bible book and chapter.');

        try {
            const response = await axios.get(API_URL, {
                params: { book, chapter },
                timeout: 15000,
                maxRedirects: 0,
                maxContentLength: MAX_API_BYTES,
                maxBodyLength: MAX_API_BYTES,
                validateStatus: status => status >= 200 && status < 300,
            });
            const data = response.data;
            if (!data || data.success !== true) {
                return reply(`❌ Chapter not found. Check the book name and chapter (for example: ${prefix}bibleaudio John 3).`);
            }

            const audioUrl = data.audioUrl || data.directUrl;
            if (typeof audioUrl !== 'string' || !audioUrl) {
                return reply('❌ The Bible audio service did not provide audio for that chapter.');
            }
            const verseText = typeof data.text === 'string' ? data.text.replace(/\n\s*\n/g, '\n').trim() : '';
            const translation = data.translation === 'kj' ? 'King James Version' : 'World English Bible';
            const chapterLabel = `${book} ${chapter}`;
            const textBody = verseText.slice(0, 12000) || '(Chapter text was not provided.)';

            await sock.sendMessage(from, {
                text: `📖 *${chapterLabel}* (${translation})\n\n${textBody}`,
            }, { quoted: msg });

            const audio = await fetchAudioBuffer(audioUrl);
            await sock.sendMessage(from, {
                audio,
                mimetype: 'audio/mpeg',
                ptt: false,
            }, { quoted: msg });
        } catch (error) {
            console.error('[bibleaudio] request failed:', error?.message || 'unknown error');
            await reply('❌ Could not retrieve Bible audio right now. Please verify the book/chapter and try again later.');
        }
    },
};
