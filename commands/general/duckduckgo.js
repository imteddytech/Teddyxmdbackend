'use strict';

const axios = require('axios');

const SEARCH_ENDPOINT = 'https://apis.xcasper.space/api/search/duckduckgo';
const MAX_QUERY_LENGTH = 300;
const MAX_RESULTS = 7;

function truncate(value, maxLength) {
    const text = typeof value === 'string' ? value.trim() : '';
    return text.length > maxLength ? `${text.slice(0, maxLength - 3)}...` : text;
}

function safeResultUrl(value) {
    if (typeof value !== 'string') return '';
    try {
        const url = new URL(value);
        return ['http:', 'https:'].includes(url.protocol) ? truncate(url.href, 400) : '';
    } catch {
        return '';
    }
}

module.exports = {
    name: 'duckduckgo',
    aliases: ['ddg', 'duck'],
    category: 'general',
    description: 'Search the web with DuckDuckGo',
    usage: '.duckduckgo <search terms>',

    async execute(sock, msg, args, extra) {
        const { from, prefix = '.', reply } = extra || {};
        const query = Array.isArray(args) ? args.join(' ').trim() : '';

        if (!query) {
            return reply(
                `🦆 *DuckDuckGo Search*\n\n` +
                `Usage: ${prefix}duckduckgo <search terms>\n` +
                `Aliases: ${prefix}ddg, ${prefix}duck`
            );
        }
        if (query.length > MAX_QUERY_LENGTH) {
            return reply(`Please keep the search query to ${MAX_QUERY_LENGTH} characters or fewer.`);
        }
        if (!from) {
            return reply('❌ Could not determine this chat. Please try again.');
        }

        let loadingMessage;
        try {
            if (typeof sock.sendPresenceUpdate === 'function') {
                await sock.sendPresenceUpdate('composing', from).catch(() => {});
            }
            loadingMessage = await sock.sendMessage(from, {
                text: `🦆 Searching DuckDuckGo for: “${query}”\nPlease wait...`
            }, { quoted: msg });

            const response = await axios.get(SEARCH_ENDPOINT, {
                params: { q: query },
                timeout: 10000,
                maxContentLength: 1024 * 1024,
                maxBodyLength: 1024 * 1024,
            });
            const data = response?.data;
            const results = Array.isArray(data?.results)
                ? data.results.filter(result => result && typeof result === 'object').slice(0, MAX_RESULTS)
                : [];

            let resultText;
            if (data?.success && results.length) {
                const total = Number.isFinite(Number(data.totalResults)) && Number(data.totalResults) > 0
                    ? Math.floor(Number(data.totalResults))
                    : results.length;
                resultText = `🦆 *DuckDuckGo Search:* “${truncate(query, MAX_QUERY_LENGTH)}”\n` +
                    `📊 *Results:* ${total} found\n\n`;

                for (const [index, result] of results.entries()) {
                    const title = truncate(result.title, 180) || 'Untitled result';
                    const description = truncate(result.description, 120);
                    const url = safeResultUrl(result.url);
                    resultText += `${index + 1}. *${title}*\n`;
                    if (description) resultText += `   📝 ${description}\n`;
                    if (url) resultText += `   🔗 ${url}\n`;
                    resultText += '\n';
                }
            } else {
                resultText = `❌ No results found for: “${truncate(query, MAX_QUERY_LENGTH)}”\nTry a different search term.`;
            }

            if (loadingMessage?.key) {
                await sock.sendMessage(from, { text: resultText, edit: loadingMessage.key });
            } else {
                await reply(resultText);
            }
        } catch (error) {
            console.error('[duckduckgo] search failed:', error?.message || 'unknown error');
            const errorText = '❌ DuckDuckGo search is temporarily unavailable. Please try again later.';
            if (loadingMessage?.key) {
                await sock.sendMessage(from, { text: errorText, edit: loadingMessage.key }).catch(() => reply(errorText));
            } else {
                await reply(errorText);
            }
        }
    }
};
