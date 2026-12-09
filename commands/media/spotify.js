/**
 * Spotify Command — powered by api.nexray.eu.cc
 * Search: GET /search/spotify?q=<query>
 * Download: GET /downloader/spotifyplay?q=<artist - title>
 * Direct send — no selection step
 */

const axios = require('axios');
const fs = require('fs');
const path = require('path');
const database = require('../../database');

const RETRY_DELAY = 3000;

// ── Helpers ───────────────────────────────────────────────────────────────────

async function withRetry(fn, retries = 3, delayMs = RETRY_DELAY) {
    let lastErr;
    for (let i = 0; i < retries; i++) {
        try {
            return await fn();
        } catch (e) {
            lastErr = e;
            const isBusy = e.message?.toLowerCase().includes('busy') ||
                           e.message?.toLowerCase().includes('try again');
            if (i < retries - 1 && isBusy) {
                await new Promise(r => setTimeout(r, delayMs));
            } else if (!isBusy) {
                throw e;
            }
        }
    }
    throw lastErr;
}

/**
 * Search Spotify — returns the top track
 */
async function searchSpotify(query) {
    return withRetry(async () => {
        const res = await axios.get(
            `https://api.nexray.eu.cc/search/spotify?q=${encodeURIComponent(query)}`,
            { timeout: 30000 }
        );
        if (!res.data?.status || !Array.isArray(res.data?.result) || !res.data.result.length) {
            throw new Error('No results found');
        }
        return res.data.result[0];
    });
}

/**
 * Download by query
 * Resolves to: { downloadUrl, title, artist, album, duration, thumbnail }
 */
async function downloadSpotify(exactQuery) {
    return withRetry(async () => {
        const res = await axios.get(
            `https://api.nexray.eu.cc/downloader/spotifyplay?q=${encodeURIComponent(exactQuery)}`,
            { timeout: 90000 }
        );
        const result = res.data?.result;
        if (!res.data?.status || !result?.download_url) {
            throw new Error('Download API returned no URL');
        }
        return {
            downloadUrl: result.download_url,
            title:       result.title     || '',
            artist:      result.artist    || '',
            album:       result.album     || '',
            duration:    result.duration  || '',
            thumbnail:   result.thumbnail || '',
        };
    });
}

// Try "Artist - Title", then title only, then the raw user query
async function resolveDownload(track, rawQuery) {
    const attempts = [
        `${track.artist} - ${track.title}`,
        `${track.title}`,
        rawQuery,
    ];
    let lastErr;
    for (const q of attempts) {
        try {
            return await downloadSpotify(q);
        } catch (e) {
            lastErr = e;
            console.error(`[spotify] download attempt failed for "${q}":`, e.message);
        }
    }
    throw lastErr;
}

// ── Module ────────────────────────────────────────────────────────────────────

module.exports = {
    name: 'spotify',
    aliases: ['sp', 'spdl', 'spplay'],
    category: 'media',
    description: 'Search and download Spotify songs',
    usage: '.spotify <song name>',

    async execute(sock, msg, args, extra) {
        let query = (args || []).join(' ').trim();

        if (!query) {
            const quoted = extra?.quoted;
            query = (quoted?.conversation || quoted?.extendedTextMessage?.text || '').trim();
        }

        if (!query) {
            return extra.reply(
                `🎵 *Spotify Downloader*\n\n` +
                `*Usage:*\n` +
                `• \`.spotify faded\` — search + send\n` +
                `• Reply to a message with \`.spotify\` — use replied text as query`
            );
        }
        if (query.length > 100) return extra.reply('📝 Song name too long! Max 100 chars.');

        const from = extra.from;
        let filePath;

        try {
            await sock.sendMessage(from, { react: { text: '🔍', key: msg.key } }).catch(() => {});

            // ── Step 1: Search (top result) ───────────────────────────────────
            const track = await searchSpotify(query);

            await sock.sendMessage(from, { react: { text: '⬇️', key: msg.key } }).catch(() => {});

            // ── Step 2: Get download link ─────────────────────────────────────
            const apiData = await resolveDownload(track, query);

            // ── Step 3: Download file ─────────────────────────────────────────
            const tempDir = path.join(__dirname, 'temp');
            if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
            filePath = path.join(tempDir, `sp_${Date.now()}.mp3`);

            const audioStream = await axios({
                method:       'get',
                url:          apiData.downloadUrl,
                responseType: 'stream',
                timeout:      600000,
            });

            const writer = fs.createWriteStream(filePath);
            audioStream.data.pipe(writer);
            await new Promise((resolve, reject) => {
                writer.on('finish', resolve);
                writer.on('error', reject);
                audioStream.data.on('error', reject);
            });

            if (!fs.existsSync(filePath) || fs.statSync(filePath).size === 0) {
                throw new Error('Download failed — file is empty');
            }

            const audioBuffer = fs.readFileSync(filePath);
            const rawTitle    = apiData.title || track.title || 'spotify';
            const cleanTitle  = rawTitle.replace(/[^\w\s.-]/gi, '').trim().substring(0, 100) || 'spotify';

            // ── Step 4: Send ──────────────────────────────────────────────────
            await sock.sendMessage(from, {
                audio:    audioBuffer,
                mimetype: 'audio/mpeg',
            }, { quoted: msg });

            await sock.sendMessage(from, {
                document: audioBuffer,
                mimetype: 'audio/mpeg',
                fileName: `${cleanTitle}.mp3`,
                caption:  `> ${database.getBotSetting('botName')}`,
            }, { quoted: msg });

            await sock.sendMessage(from, { react: { text: '✅', key: msg.key } }).catch(() => {});

        } catch (error) {
            console.error('[spotify] error:', error);
            await sock.sendMessage(from, { react: { text: '❌', key: msg.key } }).catch(() => {});
            await sock.sendMessage(from, {
                text: `🚫 Error: ${error.message}\n\n_Try again later._`,
            }, { quoted: msg }).catch(() => {});
        } finally {
            if (filePath && fs.existsSync(filePath)) {
                try { fs.unlinkSync(filePath); } catch (_) {}
            }
        }
    },
};
