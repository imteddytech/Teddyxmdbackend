// commands/tiktok.js

const axios = require('axios');
const database = require('../../database');
const APIs = require('../../utils/ai/api');

const processedMessages = new Set();

const tiktokPattern = /https?:\/\/(?:(?:www|vm|vt|m)\.)?tiktok\.com\/\S+/i;

module.exports = {
    name: 'tiktok2',
    aliases: ['tt2', 'ttdl2', 'tiktokdl2'],
    category: 'media',
    description: 'Download TikTok videos without watermark',
    usage: '.tiktok <TikTok URL>',

    async execute(sock, msg, args, extra) {
        const from = extra.from;

        try {
            if (processedMessages.has(msg.key.id)) return;
            processedMessages.add(msg.key.id);
            setTimeout(() => processedMessages.delete(msg.key.id), 5 * 60 * 1000);

            const url = args.join(' ').trim();

            if (!url) {
                return await sock.sendMessage(from, {
                    text: `❌ Please provide a TikTok URL.\n\nUsage: \`${database.getBotSetting('prefix') || '.'}tiktok <URL>\``
                }, { quoted: msg });
            }

            if (!tiktokPattern.test(url)) {
                return await sock.sendMessage(from, {
                    text: '❌ Invalid TikTok URL. Please send a valid TikTok video link.'
                }, { quoted: msg });
            }

            await sock.sendMessage(from, { react: { text: '⏳', key: msg.key } });

            let videoUrl = null;
            let imageUrls = [];
            let primaryError = null;
            try {
                const apiResponse = await axios.get(
                    `https://tikwm.com/api/?url=${encodeURIComponent(url)}&hd=1`,
                    {
                        timeout: 15000,
                        headers: { 'User-Agent': 'Mozilla/5.0' }
                    }
                );
                const body = apiResponse.data || {};
                const data = body.data;
                if (body.code === 0 && data) {
                    videoUrl = data.hdplay || data.play || data.wmplay || null;
                }
                if (!videoUrl) primaryError = body.msg || 'Primary TikTok API returned no video URL';
            } catch (error) {
                primaryError = error.message || 'Primary TikTok API failed';
                console.error('[tiktok] Primary API error:', primaryError);
            }

            if (!videoUrl) {
                try {
                    const fallback = await APIs.getKnightTikTokByUrl(url);
                    videoUrl = fallback.videoUrl;
                    imageUrls = fallback.images || [];
                } catch (error) {
                    console.error('[tiktok] KnightBot fallback failed:', error.message || error);
                }
            }

            const botName = database.getBotSetting('botName') || 'TEDDY-XMD-ULTRA';
            if (!videoUrl && imageUrls.length) {
                for (const [index, imageUrl] of imageUrls.slice(0, 10).entries()) {
                    await sock.sendMessage(from, {
                        image: { url: imageUrl },
                        ...(index === 0 ? { caption: botName } : {})
                    }, { quoted: msg });
                }
                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
                return;
            }

            if (!videoUrl) {
                console.error('[tiktok] Both download APIs failed:', primaryError || 'no media URL');
                await sock.sendMessage(from, { react: { text: '❌', key: msg.key } });
                return await sock.sendMessage(from, {
                    text: '❌ Failed to fetch video. Please try again later.'
                }, { quoted: msg });
            }

            await sock.sendMessage(from, {
                video: { url: videoUrl },
                mimetype: 'video/mp4',
                caption: botName,
            }, { quoted: msg });

            await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });

        } catch (error) {
            console.error('[tiktok] command error:', error.message || error);
            await sock.sendMessage(from, { react: { text: '❌', key: msg.key } });
            await sock.sendMessage(from, {
                text: '❌ An unexpected error occurred. Please try again.'
            }, { quoted: msg });
        }
    }
};
