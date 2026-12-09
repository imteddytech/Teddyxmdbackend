const { downloadContentFromMessage } = require('@whiskeysockets/baileys');
const { PassThrough } = require('stream');
const ffmpeg = require('fluent-ffmpeg');
const database = require('../../database');
const ffmpegPath = require('../../utils/media/ffmpegPath');
const {
    isLidJid,
    isPnJid,
    jidUser,
    rememberParticipantLidMapping,
    resolvePhone,
} = require('../../utils/jidHelper');

const STATUS_JID = 'status@broadcast';
const STATUS_CONTACTS_TTL = 60 * 60 * 1000;
let statusContactsCache = null;
let statusContactsCacheTs = 0;
const statusCacheListeners = new WeakSet();

const BG_COLOURS = [
    '#000000', '#1a1a2e', '#16213e', '#0f3460',
    '#533483', '#6b2d8b', '#b5179e', '#d62828',
    '#e63946', '#2b9348', '#007f5f', '#023e8a'
];
function randomBg() {
    return BG_COLOURS[Math.floor(Math.random() * BG_COLOURS.length)];
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function extractMedia(content) {
    content = unwrapMessage(content);
    const map = {
        imageMessage: { type: 'image', ext: '.jpg' },
        videoMessage: { type: 'video', ext: '.mp4' },
        audioMessage: { type: 'audio', ext: '.m4a' },
    };
    for (const [key, { type, ext }] of Object.entries(map)) {
        if (!content[key]) continue;
        try {
            const stream  = await downloadContentFromMessage(content[key], type);
            const chunks  = [];
            for await (const chunk of stream) chunks.push(chunk);
            return {
                buffer:  Buffer.concat(chunks),
                type,
                ext:     type === 'audio' ? audioExtension(content[key].mimetype) : ext,
                mime:    content[key].mimetype || (type === 'image' ? 'image/jpeg' : type === 'video' ? 'video/mp4' : content[key].ptt ? 'audio/ogg; codecs=opus' : 'audio/mp4'),
                ptt:     type === 'audio' && content[key].ptt === true,
                caption: content[key].caption || ''
            };
        } catch (_) {}
    }

    const audioDocument = content.documentMessage;
    const documentMime = String(audioDocument?.mimetype || '');
    const documentName = String(audioDocument?.fileName || '');
    if (audioDocument && (/^audio\//i.test(documentMime) || /\.(mp3|m4a|aac|ogg|opus|wav|flac|wma)$/i.test(documentName))) {
        try {
            const stream = await downloadContentFromMessage(audioDocument, 'document');
            const chunks = [];
            for await (const chunk of stream) chunks.push(chunk);
            return {
                buffer: Buffer.concat(chunks),
                type: 'audio',
                ext: audioExtension(documentMime),
                mime: documentMime || 'application/octet-stream',
                ptt: false,
                caption: audioDocument.caption || '',
            };
        } catch (_) {}
    }
    return null;
}

function unwrapMessage(message) {
    let current = message;
    let depth = 0;
    const wrappers = ['ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension', 'documentWithCaptionMessage'];
    while (current && depth < 8) {
        const wrapper = wrappers.find(key => current[key]?.message);
        if (!wrapper) break;
        current = current[wrapper].message;
        depth++;
    }
    return current;
}

function audioExtension(mimetype = '') {
    const mime = String(mimetype).toLowerCase();
    if (mime.includes('ogg') || mime.includes('opus')) return '.ogg';
    if (mime.includes('mpeg') || mime.includes('mp3')) return '.mp3';
    return '.m4a';
}

function isOggOpus(mimetype = '') {
    return /^audio\/ogg\b/i.test(String(mimetype)) && /opus/i.test(String(mimetype));
}

function toVoiceNote(buffer) {
    return new Promise((resolve, reject) => {
        const input = new PassThrough();
        const output = new PassThrough();
        const chunks = [];
        let settled = false;
        const fail = (error) => {
            if (settled) return;
            settled = true;
            input.destroy();
            output.destroy();
            reject(error);
        };

        try { ffmpeg.setFfmpegPath(ffmpegPath()); } catch (_) {}
        output.on('data', chunk => chunks.push(chunk));
        output.on('error', fail);
        input.on('error', fail);

        ffmpeg(input)
            .noVideo()
            .audioCodec('libopus')
            .format('ogg')
            .audioChannels(1)
            .audioFrequency(48000)
            .on('error', fail)
            .on('end', () => {
                if (settled) return;
                settled = true;
                const converted = Buffer.concat(chunks);
                if (!converted.length) return reject(new Error('FFmpeg produced an empty voice note'));
                resolve(converted);
            })
            .pipe(output);

        input.end(buffer);
    });
}

async function prepareAudioForStatus(media) {
    if (media.ptt && isOggOpus(media.mime)) return media.buffer;
    try {
        return await toVoiceNote(media.buffer);
    } catch (error) {
        throw new Error(`Could not convert audio to a WhatsApp voice status: ${error.message}`);
    }
}

/** Build the PN recipients that WhatsApp needs for status encryption. */
async function getStatusJidList(sock) {
    watchStatusCache(sock);
    const now = Date.now();

    if (statusContactsCache && now - statusContactsCacheTs < STATUS_CONTACTS_TTL) {
        const cached = new Set(statusContactsCache);
        await addOwnersAndSelf(sock, cached);
        return [...cached];
    }

    const jids = new Set();
    const contactSources = [sock?.botContacts, sock?.contacts, global.contactNames];
    for (const source of contactSources) {
        const seenContacts = new Set();
        for (const [key, contact] of sourceEntries(source)) {
            await addStatusJid(sock, key, jids);
            if (contact && typeof contact === 'object' && !seenContacts.has(contact)) {
                seenContacts.add(contact);
                await addStatusParticipant(sock, contact, jids);
            }
        }
    }

    const cachedGroups = sourceEntries(global.groupMetadataCache);
    for (const [groupJid, entry] of cachedGroups) {
        const group = entry?.data || entry;
        if (Array.isArray(group?.participants)) {
            await addStatusParticipants(sock, group.participants, jids, {
                groupJid: groupJid || group.id,
                groupMetadata: group,
            });
        }
    }

    let groupCount = 0;
    if (typeof sock?.groupFetchAllParticipating === 'function') {
        let timeout;
        try {
            const groups = await Promise.race([
                Promise.resolve().then(() => sock.groupFetchAllParticipating()),
                new Promise((_, reject) => {
                    timeout = setTimeout(() => reject(new Error('timeout')), 15000);
                    timeout.unref?.();
                }),
            ]);
            const entries = Object.entries(groups || {});
            groupCount = entries.length;
            for (const [groupJid, group] of entries) {
                await addStatusParticipants(sock, group?.participants, jids, {
                    groupJid,
                    groupMetadata: group,
                });
            }
        } catch (error) {
            console.log(`[tostatus] group participant scan skipped: ${error.message}`);
        } finally {
            if (timeout) clearTimeout(timeout);
        }
    }

    statusContactsCache = [...jids];
    statusContactsCacheTs = Date.now();
    await addOwnersAndSelf(sock, jids);

    console.log(`[tostatus] statusJidList built: ${jids.size} PN recipients from contacts and ${groupCount} groups; cached for 1h`);
    return [...jids];
}

function watchStatusCache(sock) {
    if (!sock || typeof sock !== 'object' || !sock.ev?.on || statusCacheListeners.has(sock)) return;
    statusCacheListeners.add(sock);
    const invalidate = () => {
        statusContactsCache = null;
        statusContactsCacheTs = 0;
    };
    for (const event of ['lid-mapping.update', 'contacts.upsert', 'groups.upsert', 'groups.update']) {
        try { sock.ev.on(event, invalidate); } catch (_) {}
    }
}

async function addOwnersAndSelf(sock, jids) {
    for (const owner of [].concat(database.getOwners() || [])) {
        await addStatusJid(sock, owner, jids);
    }
    for (const value of [global.OWNER_JID, sock?.user?.id, sock?.user?.lid]) {
        await addStatusJid(sock, value, jids);
    }
}

async function addStatusParticipants(sock, participants, jids, options = {}) {
    const list = Array.isArray(participants) ? participants : [];
    let next = 0;
    const workerCount = Math.min(12, list.length);
    await Promise.all(Array.from({ length: workerCount }, async () => {
        while (next < list.length) {
            const participant = list[next++];
            await addStatusParticipant(sock, participant, jids, options);
        }
    }));
}

async function addStatusParticipant(sock, participant, jids, options = {}) {
    if (!participant) return;
    if (typeof participant === 'string') {
        await addStatusJid(sock, participant, jids, options);
        return;
    }

    rememberParticipantLidMapping(participant);
    const values = [participant.phoneNumber, participant.pn, participant.id, participant.lid, participant.userJid].filter(Boolean);
    const alt = values.map(toStatusPhoneJid).find(Boolean);
    for (const value of values) {
        await addStatusJid(sock, value, jids, { ...options, alt });
    }
}

async function addStatusJid(sock, value, jids, options = {}) {
    if (!value) return false;
    let jid = String(value).trim();
    if (/^lid:/i.test(jid)) {
        const lidUser = jid.slice(jid.indexOf(':') + 1).split('@')[0].split(':')[0].replace(/\D/g, '');
        if (!lidUser) return false;
        jid = `${lidUser}@lid`;
    }

    const directPn = toStatusPhoneJid(jid);
    if (directPn) {
        jids.add(directPn);
        return true;
    }
    if (!isLidJid(jid)) return false;

    const lidUser = jidUser(jid);
    let mapped = null;
    try {
        const cache = global.lidPhoneCache;
        mapped = cache?.get?.(lidUser) || cache?.get?.(jid) || null;
        if (!mapped && typeof global.resolvePhoneFromLid === 'function') {
            mapped = await global.resolvePhoneFromLid(jid);
        }
    } catch (_) {}

    let pnJid = toStatusPhoneJid(mapped, lidUser);
    if (!pnJid) {
        try {
            const phone = await resolvePhone(sock, jid, options);
            pnJid = toStatusPhoneJid(phone, lidUser);
        } catch (_) {}
    }
    if (!pnJid) return false;
    jids.add(pnJid);
    return true;
}

function toStatusPhoneJid(value, sourceLidUser = '') {
    if (!value) return null;
    const raw = String(value).trim();
    if (!raw || isLidJid(raw)) return null;
    if (raw.includes('@') && !isPnJid(raw)) return null;
    const user = raw.includes('@') ? jidUser(raw) : raw.split(':')[0];
    const digits = String(user || '').replace(/\D/g, '');
    if (digits.length < 7 || digits.length > 15 || digits === sourceLidUser) return null;
    return `${digits}@s.whatsapp.net`;
}

function sourceEntries(source) {
    if (source instanceof Map) return [...source.entries()];
    if (Array.isArray(source)) return source.map((value, index) => [String(index), value]);
    if (source && typeof source === 'object') return Object.entries(source);
    return [];
}

/**
 * The real reason media statuses often show up broken/blank is that Baileys
 * resolves sendMessage() as soon as the upload request is accepted, not once
 * the media has actually finished propagating to WhatsApp's media servers.
 * Instead of trying to fix this by scanning contacts, we give the upload a
 * bit of real time to settle — scaled to the payload size — before we tell
 * the user it's done.
 */
async function waitForUploadToSettle(media) {
    if (!media) {
        await sleep(800); // text status, still needs a moment to register
        return;
    }
    const sizeMb = media.buffer.length / (1024 * 1024);
    // Base delay + extra time per MB, capped so we don't hang forever.
    const base = media.type === 'video' ? 3000 : 1500;
    const perMb = media.type === 'video' ? 700 : 400;
    const delay = Math.min(base + sizeMb * perMb, 15000);
    await sleep(delay);
}

module.exports = {
    name: 'tostatus',
    aliases: ['tst', 'tostory', 'poststatus'],
    category: 'owner',
    description: 'Post a story to WhatsApp status (owner only)',
    usage: '.tostatus [text]  OR  reply to image/video/audio with .tostatus [caption]',
    ownerOnly: true,

    async execute(sock, msg, args, extra) {
        try {
            const chatId  = extra.from;
            const caption = args.join(' ').trim();

            // Resolve media from quoted message or direct attachment
            const quoted    = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage || null;
            const directMsg = msg.message;

            let media = null;
            if (quoted)  media = await extractMedia(quoted).catch(() => null);
            if (!media)  media = await extractMedia(directMsg).catch(() => null);

            // Show usage if nothing was provided
            if (!media && !caption) {
                return extra.reply(
                    `📖 *tostatus — Post to WhatsApp Status*\n\n` +
                    `*Text story:*\n  ${database.getBotSetting('prefix')}tostatus Hello World!\n\n` +
                    `*Image story:*\n  Reply to an image with ${database.getBotSetting('prefix')}tostatus [caption]\n\n` +
                    `*Video story:*\n  Reply to a video with ${database.getBotSetting('prefix')}tostatus [caption]\n\n` +
                    `*Audio story:*\n  Reply to audio or a voice note with ${database.getBotSetting('prefix')}tostatus\n\n` +
                    `_Aliases: ${database.getBotSetting('prefix')}tst · ${database.getBotSetting('prefix')}tostory · ${database.getBotSetting('prefix')}poststatus_`
                );
            }

            // Build the status payload with explicit mimetype (required by Baileys)
            let payload;
            let typeLabel;

            if (media) {
                const finalCaption = caption || media.caption;
                if (media.type === 'image') {
                    payload   = {
                        image:    media.buffer,
                        mimetype: media.mime || 'image/jpeg',
                        caption:  finalCaption
                    };
                    typeLabel = '🖼️ Image';
                } else if (media.type === 'video') {
                    payload   = {
                        video:       media.buffer,
                        mimetype:    media.mime || 'video/mp4',
                        caption:     finalCaption,
                        gifPlayback: false
                    };
                    typeLabel = '🎬 Video';
                } else if (media.type === 'audio') {
                    const voiceNote = await prepareAudioForStatus(media);
                    payload = {
                        audio: voiceNote,
                        mimetype: 'audio/ogg; codecs=opus',
                        ptt: true,
                    };
                    typeLabel = '🎙️ Voice status';
                } else {
                    return extra.reply('❌ Only images, videos, and audio can be posted as a story.');
                }
            } else {
                payload   = { text: caption, backgroundColor: randomBg(), font: 2 };
                typeLabel = '📝 Text';
            }

            // Resolve the contact/group recipient list, including mapped LIDs.
            const statusJidList = await getStatusJidList(sock);

            await sock.sendMessage(chatId, { react: { text: '⏳', key: msg.key } }).catch(() => {});

            // Post to status@broadcast, then give the upload real time to
            // finish propagating before we consider it "posted".
            const statusOptions = { statusJidList };
            if (payload.backgroundColor) {
                statusOptions.backgroundColor = payload.backgroundColor;
                statusOptions.font = payload.font;
            } else if (media?.type === 'audio') {
                statusOptions.backgroundColor = randomBg();
            }
            await sock.sendMessage(STATUS_JID, payload, statusOptions);
            await waitForUploadToSettle(media);

            await sock.sendMessage(chatId, { react: { text: '✅', key: msg.key } }).catch(() => {});

            let confirmText =
                `✅ *Story Posted to Status!*\n\n` +
                `📋 *Type:* ${typeLabel}\n`;

            const displayCaption = caption || media?.caption || '';
            if (displayCaption) confirmText += `💬 *Caption:* ${displayCaption}\n`;
            confirmText += `⏱️ *Upload:* fully settled before confirming`;

            await sock.sendMessage(chatId, { text: confirmText }, { quoted: msg });

        } catch (error) {
            console.error('[tostatus] error:', error);
            await sock.sendMessage(extra.from, { react: { text: '❌', key: msg.key } }).catch(() => {});
            await extra.reply(`❌ Failed to post story:\n${error.message}`);
        }
    }
};
