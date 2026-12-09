const yts = require('yt-search');
const APIs = require('../../utils/ai/api');

module.exports = {
    name: 'video',
    aliases: ['ytv', 'ytmp4'],
    category: 'media',
    description: 'Download video from YouTube',
    usage: '.video <video name or URL>',

    async execute(sock, msg, args, extra) {
        try {
            const chatId = extra.from;
            const searchQuery = args.join(' ').trim();

            if (!searchQuery) {
                return await sock.sendMessage(chatId, {
                    text: '🎬 Please provide a video name or YouTube URL.'
                }, { quoted: msg });
            }

            await sock.sendMessage(chatId, {
                react: { text: '🎬', key: msg.key }
            });

            const isUrl = searchQuery.startsWith('http://') || searchQuery.startsWith('https://');
            let videoUrl = searchQuery;
            let title = null;

            // --- Metadata extraction (yts, best-effort) ---
            if (!isUrl) {
                const { videos } = await yts(searchQuery);
                if (!videos || videos.length === 0) {
                    return await sock.sendMessage(chatId, {
                        text: '❌ No videos found for that search.'
                    }, { quoted: msg });
                }
                const found = videos[0];
                videoUrl = found.url;
                title = found.title;
            } else {
                try {
                    const ytId = APIs.extractYouTubeId(videoUrl);
                    if (ytId) {
                        const result = await yts({ videoId: ytId });
                        if (result && result.title) {
                            title = result.title;
                        }
                    }
                } catch (e) {}
            }

            // --- Video download via Supreme API ---
            const videoData = await APIs.getSupremeYouTubeVideoByUrl(videoUrl);

            if (!videoData || !videoData.download) {
                return await sock.sendMessage(chatId, {
                    text: '❌ Failed to fetch video. Please try again later.'
                }, { quoted: msg });
            }

            const finalTitle = title || videoData.title || 'Unknown Title';
            const safeTitle = finalTitle.replace(/[^\w\s\-()]/g, '').trim() || 'video';

            // `fallback` is optional (not set by the video APIs today, kept for parity with audio)
            const sources = [...new Set([videoData.download, videoData.fallback].filter(Boolean))];
            let sent = false;
            let lastErr;

            // --- Send as VIDEO (playable in-chat) ---
            for (const src of sources) {
                try {
                    await sock.sendMessage(chatId, {
                        video: { url: src },
                        mimetype: 'video/mp4',
                        fileName: `${safeTitle}.mp4`,
                        caption: `_${finalTitle}_`
                    }, { quoted: msg });
                    sent = true;
                    break;
                } catch (err) {
                    lastErr = err;
                }
            }

            // --- Fallback: send as DOCUMENT if the inline video send failed (e.g. too large) ---
            if (!sent) {
                for (const src of sources) {
                    try {
                        await sock.sendMessage(chatId, {
                            document: { url: src },
                            mimetype: 'video/mp4',
                            fileName: `${safeTitle}.mp4`,
                            caption: `_${finalTitle}_`
                        }, { quoted: msg });
                        sent = true;
                        break;
                    } catch (err) {
                        lastErr = err;
                    }
                }
            }

            if (!sent) throw lastErr || new Error('video send failed');

        } catch (error) {
            console.error('Error in video command:', error);
            await sock.sendMessage(msg.key.remoteJid, {
                text: '❌ Download failed. Please try again later.'
            }, { quoted: msg });
        }
    }
};
