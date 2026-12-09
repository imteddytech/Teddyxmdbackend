'use strict';

const axios = require('axios');

const API_URL = 'https://apis.xcasper.space/api/search/google-lyrics';
const MAX_QUERY_LENGTH = 200;
const MAX_LYRICS_LENGTH = 3500;

module.exports = {
    name: 'lyrics2',
    aliases: ['l2', 'songtext2'],
    category: 'media',
    description: 'Search for song lyrics, including synced lyrics when available',
    usage: '.lyrics2 <song title> [by artist]',

    async execute(sock, msg, args, extra) {
        const { from, prefix = '.' } = extra || {};
        const query = Array.isArray(args) ? args.join(' ').trim() : '';

        if (!query) {
            return extra.reply(
                `📝 *LYRICS SEARCH V2*\n\n` +
                `Usage: ${prefix}lyrics2 <song title> [by artist]\n` +
                `Examples:\n` +
                `• ${prefix}lyrics2 Faded by Alan Walker\n` +
                `• ${prefix}lyrics2 Shape of You\n` +
                `• ${prefix}lyrics2 Bohemian Rhapsody`
            );
        }
        if (query.length > MAX_QUERY_LENGTH) {
            return extra.reply(`Please keep the song search under ${MAX_QUERY_LENGTH} characters.`);
        }

        try {
            const response = await axios.get(API_URL, {
                params: { q: query },
                timeout: 10000,
                maxContentLength: 1024 * 1024,
                maxBodyLength: 1024 * 1024,
            });
            const data = response.data;
            if (!data || data.success !== true || typeof data.lyrics !== 'string' || !data.lyrics.trim()) {
                return extra.reply(`❌ No lyrics found for: "${query}"\nTry checking the spelling or adding the artist name.`);
            }

            const title = typeof data.title === 'string' && data.title.trim() ? data.title.trim().slice(0, 160) : 'Song';
            const artist = typeof data.artist === 'string' && data.artist.trim() ? data.artist.trim().slice(0, 160) : 'Unknown';
            const source = typeof data.source === 'string' && data.source.trim() ? data.source.trim().slice(0, 100) : 'Unknown';
            let lyrics = typeof data.syncedLyrics === 'string' && data.syncedLyrics.trim()
                ? data.syncedLyrics
                : data.lyrics;
            const truncated = lyrics.length > MAX_LYRICS_LENGTH;
            if (truncated) lyrics = `${lyrics.slice(0, MAX_LYRICS_LENGTH)}\n\n... (lyrics truncated)`;

            const additionalSources = Number.isFinite(data.totalSources) && data.totalSources > 1
                ? ` + ${Math.floor(data.totalSources) - 1} more sources`
                : '';
            const result =
                `🎵 *${title}*\n` +
                `🎤 *Artist:* ${artist}\n` +
                `📡 *Source:* ${source}${additionalSources}\n\n` +
                `📖 *Lyrics:*\n━━━━━━━━━━━━━━━━━━━━━━\n${lyrics}\n━━━━━━━━━━━━━━━━━━━━━━`;
            const finalText = truncated ? `${result}\n\n⚠️ *Lyrics truncated due to length*` : result;

            // Artwork URLs are provider-controlled; avoid making Baileys fetch an untrusted URL.
            await sock.sendMessage(from, { text: finalText }, { quoted: msg });
        } catch (error) {
            console.error('[lyrics2] search failed:', error?.message || 'unknown error');
            return extra.reply('❌ Could not search lyrics right now. Please try again later.');
        }
    },
};
