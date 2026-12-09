'use strict';

const axios = require('axios');

const API_ENDPOINT = 'https://apis.xcasper.space/api/search/playstore';
const MAX_QUERY_LENGTH = 100;
const MAX_FIELD_LENGTH = 180;

function cleanText(value, maxLength = MAX_FIELD_LENGTH) {
    return String(value ?? '')
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .replace(/[*_~`]/g, '')
        .trim()
        .slice(0, maxLength);
}

function safeHttpsUrl(value) {
    try {
        const url = new URL(String(value));
        return url.protocol === 'https:' ? url.href : '';
    } catch {
        return '';
    }
}

module.exports = {
    name: 'playstore',
    aliases: ['googleplay'],
    category: 'general',
    description: 'Search Google Play Store for apps',
    usage: '.playstore <app name>',

    async execute(sock, msg, args, extra) {
        const chatId = extra?.from || msg?.key?.remoteJid;
        const query = Array.isArray(args) ? args.join(' ').trim() : '';
        const prefix = typeof extra?.prefix === 'string' ? extra.prefix : '.';

        if (!query) {
            return extra.reply(
                `📱 *Google Play Store Search*\n\n` +
                `Usage: ${prefix}playstore <app name>\n` +
                `Example: ${prefix}playstore whatsapp`
            );
        }
        if (query.length > MAX_QUERY_LENGTH) {
            return extra.reply(`Please keep the app search under ${MAX_QUERY_LENGTH} characters.`);
        }

        try {
            const response = await axios.get(API_ENDPOINT, {
                params: { query },
                timeout: 10000,
                maxContentLength: 1024 * 1024,
                maxBodyLength: 1024 * 1024,
            });

            const data = response?.data;
            const apps = Array.isArray(data?.results) ? data.results.slice(0, 5) : [];
            if (!data?.success || apps.length === 0) {
                return extra.reply(`❌ No apps found for: "${cleanText(query)}"\nTry another app name or check the spelling.`);
            }

            const resultLines = [
                `📱 *Play Store Search:* "${cleanText(query)}"`,
                `📊 *Found:* ${Number.isFinite(Number(data.total)) ? Math.max(0, Number(data.total)) : apps.length} apps`,
                '━━━━━━━━━━━━━━━━━━━━━━',
                '',
            ];

            apps.forEach((app, index) => {
                let name = cleanText(app?.name, 120) || cleanText(app?.developer, 120) || 'App';
                let rating = cleanText(app?.rating) || 'N/A';
                const ratingMatch = name.match(/Rated ([\d.]+) stars/i);
                if (ratingMatch) {
                    rating = ratingMatch[1];
                    name = 'App';
                }
                const developer = cleanText(app?.developer, 120);
                const link = safeHttpsUrl(app?.url);

                resultLines.push(`${index + 1}. 📱 *${name}*`);
                if (developer) resultLines.push(`   👨‍💻 Developer: ${developer}`);
                resultLines.push(`   ⭐ Rating: ${rating} / 5.0`);
                if (link) resultLines.push(`   🔗 ${link}`);
                resultLines.push('');
            });

            const text = resultLines.join('\n').trim();
            if (chatId) {
                await sock.sendMessage(chatId, { text }, { quoted: msg });
            } else {
                return extra.reply(text);
            }
        } catch (error) {
            console.error('[playstore] search request failed:', error?.code || 'request error');
            return extra.reply('❌ Play Store search is temporarily unavailable. Please try again later.');
        }
    },
};
