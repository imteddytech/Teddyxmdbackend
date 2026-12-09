const database = require('../../database');
const {
    buildComparableIds,
    getLidMappingValue,
    isLidJid,
    jidUser,
    rememberParticipantLidMapping,
    resolvePhone,
} = require('../../utils/jidHelper');

module.exports = {
    name: 'sudolist',
    aliases: ['modlist', 'listsudo', 'sudos'],
    category: 'owner',
    description: 'List all sudo (moderator) users',
    usage: '.sudolist',
    ownerOnly: true,

    async execute(sock, msg, args, extra = {}) {
        const { from, reply } = extra;
        const mods = database.getModerators();

        if (!mods || mods.length === 0) {
            return reply('📭 No sudo users have been added yet.\n\nUse *.addsudo* to add one.');
        }

        const mentions = [];
        const mentionSet = new Set();
        const lines = await Promise.all(mods.map((id, index) => formatModerator(
            sock,
            id,
            index,
            from,
            extra.groupMetadata,
            mentions,
            mentionSet,
        )));

        await sock.sendMessage(from, {
            text: `👑 *Sudo Users (${mods.length})*\n\n${lines.join('\n')}\n\n_These users can run moderator-level commands._`,
            mentions,
        }, { quoted: msg });
    }
};

async function formatModerator(sock, id, index, groupJid, groupMetadata, mentions, mentionSet) {
    const raw = String(id ?? '').trim();
    let lidJid = null;
    let phone = null;

    if (/^lid:/i.test(raw)) {
        const lidUser = raw.slice(raw.indexOf(':') + 1).split('@')[0].split(':')[0].replace(/\D/g, '');
        if (lidUser) lidJid = `${lidUser}@lid`;
    } else if (isLidJid(raw)) {
        const lidUser = jidUser(raw);
        if (lidUser) lidJid = `${lidUser}@lid`;
    } else {
        const digits = raw.replace(/\D/g, '');
        if (digits.length >= 7 && digits.length <= 15) phone = digits;
    }

    if (lidJid) {
        phone = await resolvePhone(sock, lidJid, {
            groupJid: String(groupJid || '').endsWith('@g.us') ? groupJid : null,
            groupMetadata,
        });
    } else if (phone) {
        const mappedLid = getLidMappingValue(phone, 'pnToLid');
        if (mappedLid) lidJid = `${mappedLid}@lid`;
    }

    phone = phone ? String(phone).replace(/\D/g, '') : null;
    if (phone && (phone.length < 7 || phone.length > 15)) phone = null;

    const identityJids = [
        phone ? `${phone}@s.whatsapp.net` : null,
        lidJid,
    ].filter(Boolean);
    const profile = findWhatsAppProfile(sock, identityJids, groupMetadata);

    if (phone) {
        const phoneJid = `${phone}@s.whatsapp.net`;
        addMention(phoneJid, mentions, mentionSet);
        return `${index + 1}. @${phone}${profile.displayName ? ` — ${profile.displayName}` : ''}${profile.username ? ` (@${profile.username})` : ''}`;
    }

    if (lidJid) {
        const lidUser = jidUser(lidJid);
        addMention(lidJid, mentions, mentionSet);
        return `${index + 1}. @${lidUser} (LID)${profile.displayName ? ` — ${profile.displayName}` : ''}${profile.username ? ` (@${profile.username})` : ''}`;
    }

    return `${index + 1}. ${raw || 'Unknown WhatsApp user'}`;
}

function addMention(jid, mentions, mentionSet) {
    if (!jid || mentionSet.has(jid)) return;
    mentionSet.add(jid);
    mentions.push(jid);
}

function findWhatsAppProfile(sock, targetJids, groupMetadata) {
    const emptyProfile = { displayName: null, username: null };
    if (!targetJids.length) return emptyProfile;
    const targetIds = new Set(targetJids.flatMap(buildComparableIds));

    for (const participant of groupMetadata?.participants || []) {
        if (!participant || typeof participant !== 'object') continue;
        rememberParticipantLidMapping(participant);
        const ids = [participant.id, participant.lid, participant.userJid, participant.phoneNumber, participant.pn];
        if (matchesIdentity(ids, targetIds)) {
            const profile = getProfile(participant);
            if (profile.displayName || profile.username) return profile;
        }
    }

    for (const contactSource of [sock?.contacts, sock?.botContacts, sock?.botStore?.contacts]) {
        for (const [key, contact] of entries(contactSource)) {
            if (!contact || typeof contact !== 'object') continue;
            rememberParticipantLidMapping(contact);
            if (matchesIdentity([key, contact.id, contact.lid, contact.userJid, contact.phoneNumber, contact.pn], targetIds)) {
                const profile = getProfile(contact);
                if (profile.displayName || profile.username) return profile;
            }
        }
    }

    const chats = sock?.botStore?.messages;
    if (chats instanceof Map) {
        for (const chatMessages of chats.values()) {
            const messages = chatMessages instanceof Map ? chatMessages.values() : [];
            for (const message of messages) {
                if (!message?.pushName) continue;
                const key = message.key || {};
                const ids = [key.participant, key.participantAlt, key.participantPn, key.remoteJid, key.remoteJidAlt, key.remotePn];
                if (matchesIdentity(ids, targetIds)) {
                    const profile = {
                        displayName: cleanName(message.pushName),
                        username: cleanUsername(key.participantUsername || key.remoteJidUsername),
                    };
                    if (profile.displayName || profile.username) return profile;
                }
            }
        }
    }

    return emptyProfile;
}

function matchesIdentity(values, targetIds) {
    return values.filter(Boolean).some(value => buildComparableIds(value).some(id => targetIds.has(id)));
}

function entries(source) {
    if (source instanceof Map) return [...source.entries()];
    if (Array.isArray(source)) return source.map((item, index) => [String(index), item]);
    if (source && typeof source === 'object') return Object.entries(source);
    return [];
}

function getProfile(value) {
    const username = cleanUsername(value.username || value.userName);
    for (const candidate of [value.notify, value.name, value.pushName, value.verifiedName, value.displayName]) {
        const name = cleanName(candidate);
        if (name) return { displayName: name, username };
    }
    return { displayName: null, username };
}

function cleanUsername(value) {
    const username = String(value || '').trim().replace(/^@+/, '').replace(/[\r\n\s]+/g, '');
    return username || null;
}

function cleanName(value) {
    const name = String(value || '').replace(/[\r\n]+/g, ' ').trim();
    return name || null;
}
