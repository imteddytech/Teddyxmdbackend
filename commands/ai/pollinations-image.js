'use strict';

const axios = require('axios');
const dns = require('dns').promises;
const net = require('net');

const API_URL = 'https://apiz.xcasper.space/api/ai/pollinations-image';
const IMAGE_MAX_BYTES = 12 * 1024 * 1024;
const PROMPT_MAX_LENGTH = 500;

function isPublicAddress(address) {
    const version = net.isIP(address);
    if (version === 4) {
        const octets = address.split('.').map(Number);
        const [a, b] = octets;
        return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
            (a === 169 && b === 254) ||
            (a === 172 && b >= 16 && b <= 31) ||
            (a === 192 && b === 168) ||
            (a === 100 && b >= 64 && b <= 127) ||
            (a === 192 && b === 0) ||
            (a === 192 && b === 2) ||
            (a === 198 && (b === 18 || b === 19 || b === 51)) ||
            (a === 203 && b === 0));
    }
    if (version !== 6) return false;

    const normalized = address.toLowerCase().split('%')[0];
    if (normalized.startsWith('::ffff:')) {
        const mapped = normalized.slice(7);
        return net.isIP(mapped) === 4 && isPublicAddress(mapped);
    }
    // Only global-unicast 2000::/3 addresses are accepted.
    const first = parseInt(normalized.split(':')[0] || '0', 16);
    return first >= 0x2000 && first <= 0x3fff && !normalized.startsWith('2001:db8:');
}

async function getPinnedPublicAddresses(hostname) {
    if (net.isIP(hostname)) {
        if (!isPublicAddress(hostname)) throw new Error('Image service returned a non-public address.');
        return [{ address: hostname, family: net.isIP(hostname) }];
    }
    const addresses = await dns.lookup(hostname, { all: true, verbatim: true });
    if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
        throw new Error('Image service returned a non-public address.');
    }
    return addresses;
}

function pinnedLookup(addresses) {
    return (_hostname, options, callback) => {
        const opts = typeof options === 'object' && options !== null ? options : {};
        const cb = typeof options === 'function' ? options : callback;
        const candidates = opts.family
            ? addresses.filter(item => item.family === opts.family)
            : addresses;
        if (!candidates.length) return cb(new Error('No safe address available.'));
        if (opts.all) return cb(null, candidates);
        return cb(null, candidates[0].address, candidates[0].family);
    };
}

async function fetchImage(imageUrl) {
    let parsed;
    try {
        parsed = new URL(imageUrl);
    } catch {
        throw new Error('Image service returned an invalid image URL.');
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
        throw new Error('Image service returned an unsafe image URL.');
    }

    const addresses = await getPinnedPublicAddresses(parsed.hostname);
    const response = await axios.get(parsed.href, {
        responseType: 'arraybuffer',
        timeout: 30000,
        maxRedirects: 0,
        maxContentLength: IMAGE_MAX_BYTES,
        maxBodyLength: IMAGE_MAX_BYTES,
        lookup: pinnedLookup(addresses),
        validateStatus: status => status >= 200 && status < 300,
    });
    const contentType = String(response.headers['content-type'] || '').toLowerCase();
    const image = Buffer.from(response.data);
    if (!contentType.startsWith('image/') || image.length === 0 || image.length > IMAGE_MAX_BYTES) {
        throw new Error('The image service returned invalid image data.');
    }
    return { image, contentType };
}

module.exports = {
    name: 'pollinations-image',
    aliases: ['pimg'],
    category: 'ai',
    description: 'Generate an image from a text prompt using Pollinations AI',
    usage: '.pollinations-image <image description>',

    async execute(sock, msg, args, extra) {
        const chatId = extra?.from || msg?.key?.remoteJid;
        const reply = extra?.reply || (text => sock.sendMessage(chatId, { text }, { quoted: msg }));
        const prompt = Array.isArray(args) ? args.join(' ').trim() : '';

        if (!prompt) {
            return reply(
                '🎨 *Pollinations Image Generator*\n\n' +
                '*Usage:* .pollinations-image <image description>\n' +
                '*Example:* .pollinations-image a golden lion\n' +
                '*Model:* Flux'
            );
        }
        if (prompt.length > PROMPT_MAX_LENGTH) {
            return reply(`Please keep the image prompt to ${PROMPT_MAX_LENGTH} characters or fewer.`);
        }

        try {
            if (typeof sock.sendPresenceUpdate === 'function') {
                await sock.sendPresenceUpdate('composing', chatId).catch(() => {});
            }
            const response = await axios.get(API_URL, {
                params: { prompt, model: 'flux' },
                timeout: 90000,
                maxRedirects: 0,
                maxContentLength: 1024 * 1024,
            });
            const data = response.data;
            if (data?.success === false) throw new Error('Image generation was unsuccessful.');
            const imageUrl = data?.data?.image_url || data?.image_url;
            if (typeof imageUrl !== 'string' || !imageUrl) {
                throw new Error('The image service returned no image URL.');
            }

            const { image, contentType } = await fetchImage(imageUrl);
            await sock.sendMessage(chatId, {
                image,
                mimetype: contentType.split(';')[0],
                caption: `🎨 *Generated Image*\n\n📝 *Prompt:* ${prompt}\n🎨 *Model:* Flux\n🎯 *Source:* Pollinations AI`,
            }, { quoted: msg });
        } catch (error) {
            console.error('[pollinations-image] generation failed:', error.message || error);
            return reply('❌ Image generation failed. Please try again later.');
        }
    },
};
