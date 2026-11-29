/**
 * View Once reveal commands.
 * .vv  downloads the replied-to View Once media and re-uploads it in this chat.
 * .vv2 downloads the media and re-uploads it to the bot's own WhatsApp chat.
 *
 * We deliberately do not relay the original encrypted message payload: a
 * successful relayMessage() only means the local socket accepted the request,
 * and does not prove that the media was re-uploaded/delivered as ordinary media.
 */
'use strict';

const { downloadContentFromMessage } = require('../../utils/baileys-bridge.js');

const VIEW_ONCE_WRAPPERS = [
    'viewOnceMessageV2Extension',
    'viewOnceMessageV2',
    'viewOnceMessage',
];
const MEDIA_TYPES = {
    imageMessage: 'image',
    videoMessage: 'video',
    audioMessage: 'audio',
};

function getSelfJid(sock) {
    // Keep the server (@s.whatsapp.net or @lid) intact. Only remove a device
    // suffix; converting an LID into a phone-number JID creates a wrong target.
    const candidates = [sock?.user?.id, sock?.user?.lid, sock?.user?.jid].filter(Boolean);
    for (const candidate of candidates) {
        const jid = String(candidate).trim();
        if (jid.includes('@')) return jid.replace(/:\d+(?=@)/, '');
    }
    throw new Error('Could not determine the bot WhatsApp JID for .vv2');
}

function unwrapViewOnce(content) {
    let current = content;
    let foundViewOnce = false;

    for (let depth = 0; depth < 15 && current && typeof current === 'object'; depth++) {
        let next = null;
        for (const wrapper of VIEW_ONCE_WRAPPERS) {
            if (current[wrapper]?.message) {
                foundViewOnce = true;
                next = current[wrapper].message;
                break;
            }
        }
        if (!next && current.ephemeralMessage?.message) next = current.ephemeralMessage.message;
        if (!next && current.documentWithCaptionMessage?.message) next = current.documentWithCaptionMessage.message;
        if (!next) break;
        current = next;
    }

    if (!current || typeof current !== 'object') return null;
    const type = Object.keys(MEDIA_TYPES).find((key) => current[key]);
    if (!type) return null;
    const media = current[type];
    if (media?.viewOnce) foundViewOnce = true;
    if (!foundViewOnce) return null;
    return { type, media };
}

async function downloadToBuffer(media, downloadType) {
    // Baileys needs the original mediaKey to derive the decryption key.
    // Detect incomplete quoted-message payloads before calling the decryptor.
    const mediaKey = media?.mediaKey;
    const hasMediaKey = (Buffer.isBuffer(mediaKey) || mediaKey instanceof Uint8Array)
        ? mediaKey.byteLength > 0
        : typeof mediaKey === 'string' && mediaKey.length > 0;
    if (!hasMediaKey) {
        throw new Error('The saved View Once message has an empty media key. Reply to the original View Once message again (not a forwarded/quoted copy), then run the command.');
    }
    const stream = await downloadContentFromMessage(media, downloadType);
    const chunks = [];
    if (stream && typeof stream[Symbol.asyncIterator] === 'function') {
        for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    } else if (stream && typeof stream.pipe === 'function') {
        const parts = [];
        await new Promise((resolve, reject) => {
            stream.on('data', chunk => parts.push(Buffer.from(chunk)));
            stream.once('end', resolve);
            stream.once('error', reject);
        });
        chunks.push(...parts);
    } else {
        throw new Error('WhatsApp media downloader returned an invalid stream');
    }
    const buffer = Buffer.concat(chunks);
    if (!buffer.length) throw new Error('WhatsApp returned an empty View Once media file');
    return buffer;
}

async function uploadAsNormalMedia(sock, targetJid, extracted) {
    const { type, media } = extracted;
    const buffer = await downloadToBuffer(media, MEDIA_TYPES[type]);
    let payload;
    if (type === 'imageMessage') {
        payload = { image: buffer, ...(media.caption ? { caption: media.caption } : {}), ...(media.mimetype ? { mimetype: media.mimetype } : {}) };
    } else if (type === 'videoMessage') {
        payload = { video: buffer, ...(media.caption ? { caption: media.caption } : {}), mimetype: media.mimetype || 'video/mp4' };
    } else {
        payload = { audio: buffer, mimetype: media.mimetype || 'audio/ogg; codecs=opus', ptt: Boolean(media.ptt) };
    }
    const sent = await sock.sendMessage(targetJid, payload);
    if (!sent?.key?.id) throw new Error('WhatsApp did not return a message ID after uploading the media');
    return sent;
}

module.exports = {
    name: 'viewonce',
    aliases: ['vv', 'vv2', 'rvo', 'readvo', 'readviewonce'],
    category: 'owner',
    ownerOnly: true,
    description: 'Reveal View Once media — .vv sends in this chat; .vv2 sends to the bot DM',
    usage: '.vv (reply to View Once) or .vv2 (reply to View Once)',

    async execute(sock, msg, args, extra) {
        const chatId = extra.from || msg.key?.remoteJid;
        const command = String(extra.command || args?.[0] || 'vv').toLowerCase();
        const sendToCurrentChat = command !== 'vv2';

        try {
            const ctx = msg.message?.extendedTextMessage?.contextInfo
                || msg.message?.imageMessage?.contextInfo
                || msg.message?.videoMessage?.contextInfo
                || msg.message?.documentMessage?.contextInfo
                || msg.message?.stickerMessage?.contextInfo;

            if (!ctx?.quotedMessage) {
                await sock.sendMessage(chatId, {
                    text: `📥 Reply to a View Once message using *.${sendToCurrentChat ? 'vv' : 'vv2'}*.`,
                }, { quoted: msg });
                return;
            }

            const originalId = ctx.stanzaId;
            let original = originalId && global.viewOnceCache instanceof Map
                ? global.viewOnceCache.get(String(originalId)) : null;

            if (!original && originalId && sock.botStore?.loadMessage) {
                const candidates = [...new Set([ctx.remoteJid, ctx.remoteJidAlt, chatId].filter(Boolean))];
                for (const jid of candidates) {
                    try {
                        original = await sock.botStore.loadMessage(jid, String(originalId));
                        if (original) break;
                    } catch (_) { /* try next known JID */ }
                }
            }

            // Prefer the immutable full message captured at messages.upsert. The
            // contextInfo.quotedMessage can be a reduced preview without mediaKey.
            const source = original?.message || ctx.quotedMessage;
            const extracted = unwrapViewOnce(source);
            if (!extracted) {
                await sock.sendMessage(chatId, {
                    text: '❌ I could not find View Once image, video, or audio data in that reply. Try replying directly to the original View Once message.',
                }, { quoted: msg });
                return;
            }

            const targetJid = sendToCurrentChat ? chatId : getSelfJid(sock);
            const sent = await uploadAsNormalMedia(sock, targetJid, extracted);

            // Only acknowledge after sendMessage has returned a real message key.
            await sock.sendMessage(chatId, { react: { text: '✅', key: msg.key } });
            if (!sendToCurrentChat) {
                await sock.sendMessage(chatId, {
                    text: `✅ Media upload completed to your WhatsApp chat (${targetJid}). Message ID: ${sent.key.id}`,
                }, { quoted: msg });
            }
        } catch (error) {
            console.error('[VIEWONCE ERROR]', error?.stack || error);
            await sock.sendMessage(chatId, {
                text: `❌ Failed to reveal View Once media.\n\n${error?.message || 'Unknown error'}`,
            }, { quoted: msg });
        }
    },
};
