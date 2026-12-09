const yts = require('yt-search');
const APIs = require('../../utils/ai/api');

async function searchYouTube(query) {
    let lastError;
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            return await yts(query);
        } catch (error) {
            lastError = error;
            if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 800));
        }
    }
    throw lastError || new Error('YouTube search failed');
}

module.exports = {
    name: 'play2',
    aliases: ['song2', 'yta2'],
    category: 'media',
    description: 'Download audio from YouTube (audio format)',
    usage: '.play2 <song name or URL>',

    async execute(sock, msg, args, extra) {
        const chatId = extra?.from || msg?.key?.remoteJid;
        try {
            const searchQuery = Array.isArray(args) ? args.join(' ').trim() : String(args ?? '').trim();
            if (!searchQuery) {
                return await sock.sendMessage(chatId, {
                    text: '🎵 Please provide a song name or YouTube URL.'
                }, { quoted: msg });
            }

            await sock.sendMessage(chatId, {
                react: { text: '🎼', key: msg.key }
            });

            const isUrl = /^https?:\/\//i.test(searchQuery);
            let videoUrl;
            let title = null;

            if (isUrl) {
                const videoId = APIs.extractYouTubeId(searchQuery);
                if (!videoId) {
                    return await sock.sendMessage(chatId, {
                        text: '❌ Please provide a valid YouTube video URL or a song name.'
                    }, { quoted: msg });
                }
                videoUrl = `https://www.youtube.com/watch?v=${videoId}`;
                try {
                    const metadata = await searchYouTube({ videoId });
                    if (typeof metadata?.title === 'string') title = metadata.title;
                } catch { /* title lookup is optional; the downloader can still proceed */ }
            } else {
                const searchResult = await searchYouTube(searchQuery);
                const videos = Array.isArray(searchResult?.videos) ? searchResult.videos : [];
                const video = videos.find(item => item && typeof item.url === 'string' && APIs.extractYouTubeId(item.url));
                if (!video) {
                    return await sock.sendMessage(chatId, {
                        text: '❌ No songs found for that search.'
                    }, { quoted: msg });
                }
                videoUrl = video.url;
                title = typeof video.title === 'string' ? video.title.trim() : null;
            }

            const audioData = await APIs.getSupremeYouTubeAudioByUrl(videoUrl);
            const download = typeof audioData?.download === 'string' && /^https?:\/\//i.test(audioData.download)
                ? audioData.download
                : null;
            if (!download) {
                return await sock.sendMessage(chatId, {
                    text: '❌ Failed to fetch audio. Please try again later.'
                }, { quoted: msg });
            }

            const finalTitle = String(audioData.title || title || 'Unknown Title').trim() || 'Unknown Title';
            const safeTitle = finalTitle.replace(/[^\w\s\-()]/g, '').trim().slice(0, 100) || 'audio';
            await sock.sendMessage(chatId, {
                audio: { url: download },
                mimetype: 'audio/mpeg',
                fileName: `${safeTitle}.mp3`,
                ptt: false
            }, { quoted: msg });
        } catch (error) {
            console.error(`[play2] download failed: ${APIs.safeErrorMessage(error)}`);
            try {
                await sock.sendMessage(chatId, {
                    text: '❌ Download failed. Please try again later.'
                }, { quoted: msg });
            } catch (replyError) {
                console.error(`[play2] could not send failure reply: ${APIs.safeErrorMessage(replyError)}`);
            }
        }
    }
};
