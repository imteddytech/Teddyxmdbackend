'use strict';

const { downloadContentFromMessage } = require('@whiskeysockets/baileys');

const FOOTER = '> post  ALICIAH | CASPER TECH';
const MAX_MEDIA_BYTES = 32 * 1024 * 1024;
const MEDIA_TYPES = Object.freeze({
    imageMessage: { type: 'image', field: 'image' },
    stickerMessage: { type: 'sticker', field: 'sticker' },
    videoMessage: { type: 'video', field: 'video' },
});
const VIEW_ONCE_WRAPPERS = [
    'viewOnceMessage',
    'viewOnceMessageV2',
    'viewOnceMessageV2Extension',
];

function getQuotedMedia(msg) {
    const context = msg?.message?.extendedTextMessage?.contextInfo;
    let current = context?.quotedMessage;
    if (!current) return null;

    for (let depth = 0; current && depth < 8; depth++) {
        if (VIEW_ONCE_WRAPPERS.some(key => current[key])) return { blockedViewOnce: true };

        for (const [messageKey, mediaInfo] of Object.entries(MEDIA_TYPES)) {
            const media = current[messageKey];
            if (media) {
                if (media.viewOnce === true) return { blockedViewOnce: true };
                return { media, ...mediaInfo };
            }
        }

        if (current.ephemeralMessage?.message) {
            current = current.ephemeralMessage.message;
            continue;
        }
        if (current.documentWithCaptionMessage?.message) {
            current = current.documentWithCaptionMessage.message;
            continue;
        }
        break;
    }
    return null;
}

async function downloadBuffer(media, type) {
    const stream = await downloadContentFromMessage(media, type);
    const chunks = [];
    let size = 0;
    for await (const chunk of stream) {
        size += chunk.length;
        if (size > MAX_MEDIA_BYTES) {
            stream.destroy?.();
            throw new Error('Quoted media exceeds the 32 MB forwarding limit.');
        }
        chunks.push(chunk);
    }
    if (!size) throw new Error('Quoted media download returned no data.');
    return Buffer.concat(chunks, size);
}

async function resolveGroup(sock, ref) {
    if (typeof sock.groupFetchAllParticipating !== 'function') {
        return { error: 'Group lookup is unavailable in this bot connection.' };
    }

    const participating = await sock.groupFetchAllParticipating();
    const groups = Object.entries(participating || {}).map(([jid, group]) => ({
        ...group,
        id: group?.id || jid,
    }));
    const isMember = jid => Object.prototype.hasOwnProperty.call(participating || {}, jid) ||
        groups.some(group => group.id === jid);

    if (/^\d+@g\.us$/.test(ref)) {
        if (!isMember(ref)) return { error: `The bot is not a member of ${ref}.` };
        const group = groups.find(item => item.id === ref);
        return { jid: ref, subject: group?.subject || ref };
    }

    const linkMatch = ref.match(/chat\.whatsapp\.com\/([A-Za-z0-9]+)/i);
    if (linkMatch) {
        if (typeof sock.groupGetInviteInfo !== 'function') {
            return { error: 'Invite-link lookup is unavailable in this bot connection.' };
        }
        try {
            const info = await sock.groupGetInviteInfo(linkMatch[1]);
            if (!info?.id) return { error: 'That invite link did not resolve to a group.' };
            if (!isMember(info.id)) {
                return { error: `The bot is not a member of "${info.subject || info.id}".` };
            }
            return { jid: info.id, subject: info.subject || info.id };
        } catch {
            return { error: 'That invite link did not resolve to a group.' };
        }
    }

    const query = ref.toLowerCase();
    const matches = groups.filter(group => (group.subject || '').toLowerCase().includes(query));
    if (!matches.length) {
        return { error: `No group found matching "${ref}". Use .mygroups to see the groups the bot is in.` };
    }
    if (matches.length > 1) {
        const list = matches.slice(0, 10).map(group => `• ${group.subject || group.id} (${group.id})`).join('\n');
        return { error: `Several groups match "${ref}":\n${list}\n\nBe more specific, or use the group JID / invite link.` };
    }
    return { jid: matches[0].id, subject: matches[0].subject || matches[0].id };
}

module.exports = {
    name: 'post',
    aliases: ['grouppost', 'gpost', 'sendgroup', 'postgroup'],
    category: 'owner',
    ownerOnly: true,
    description: 'Post text or quoted image, sticker, or video to a group the bot has joined',
    usage: '.post <group JID | invite link | name> | <text> (or reply to media)',

    async execute(sock, msg, args, extra) {
        extra = extra || {};
        const chatId = extra.from || msg?.key?.remoteJid;
        const reply = text => typeof extra.reply === 'function'
            ? extra.reply(text)
            : sock.sendMessage(chatId, { text }, { quoted: msg });

        if (!extra.isOwner) return reply('❌ This command is restricted to the bot owner.');

        const prefix = extra.prefix || '.';
        const raw = (args || []).join(' ').trim();
        let ref;
        let text;
        if (raw.includes('|')) {
            const [refPart, ...textParts] = raw.split('|');
            ref = (refPart || '').trim();
            text = textParts.join('|').trim();
        } else {
            ref = (args?.[0] || '').trim();
            text = (args || []).slice(1).join(' ').trim();
        }

        if (!ref) {
            return reply(
                `📣 *Post to a group*\n\n📝 *Usage:* \`${prefix}post <group> | <text>\`\n\n` +
                `Group can be a JID, an invite link, or a name:\n` +
                `• \`${prefix}post 120363415416276985@g.us | hello everyone\`\n` +
                `• \`${prefix}post https://chat.whatsapp.com/AbCdEfG | hello everyone\`\n` +
                `• \`${prefix}post Baileys Report Test | hello everyone\`\n\n` +
                `Or reply to a photo/sticker/video with \`${prefix}post <group>\` to forward it there.\n\n` +
                `The bot must already be a member of the group. See \`${prefix}mygroups\` for the list.\n\n${FOOTER}`
            );
        }

        let resolved;
        try {
            resolved = await resolveGroup(sock, ref);
        } catch {
            return reply(`❌ *Post failed:* Could not look up that group.\n\n${FOOTER}`);
        }
        if (resolved.error) return reply(`❌ *Post failed:* ${resolved.error}\n\n${FOOTER}`);

        const quotedMedia = getQuotedMedia(msg);
        if (quotedMedia?.blockedViewOnce) {
            return reply(`❌ View-once media cannot be forwarded with this command.\n\n${FOOTER}`);
        }

        try {
            let sent;
            if (quotedMedia) {
                const buffer = await downloadBuffer(quotedMedia.media, quotedMedia.type);
                const content = quotedMedia.field === 'sticker'
                    ? { sticker: buffer }
                    : { [quotedMedia.field]: buffer, caption: text || '' };
                sent = await sock.sendMessage(resolved.jid, content);
            } else if (text) {
                sent = await sock.sendMessage(resolved.jid, { text });
            } else {
                return reply(`❌ *Give me something to post:* text after the group, or reply to a photo/sticker/video.\n\n${FOOTER}`);
            }

            return reply(`✅ *Posted to "${resolved.subject}".*\n\n🆔 Message ID: ${sent?.key?.id || 'sent'}\n\n${FOOTER}`);
        } catch (error) {
            const reason = error?.message || 'Unknown error';
            return reply(`❌ *Post failed:* ${reason}\n\nMake sure the bot is still a member of "${resolved.subject}".\n\n${FOOTER}`);
        }
    },
};
