'use strict';

function normalizeJid(value) {
    if (typeof value !== 'string') return '';
    const jid = value.trim().toLowerCase();
    const at = jid.lastIndexOf('@');
    if (at <= 0) return '';
    const user = jid.slice(0, at).split(':')[0];
    const server = jid.slice(at + 1);
    return user && server ? `${user}@${server}` : '';
}

function participantJids(participant) {
    return [...new Set([
        participant?.id,
        participant?.jid,
        participant?.phoneNumber,
        participant?.pn,
        participant?.lid,
        participant?.userJid
    ].map(normalizeJid).filter(Boolean))];
}

async function loadRosterAndPresence(sock, groupJid) {
    const metadata = await sock.groupMetadata(groupJid);
    if (!Array.isArray(metadata?.participants)) {
        throw new Error('WhatsApp did not return the group member list.');
    }

    const seen = new Set();
    const members = [];
    for (const participant of metadata.participants) {
        const ids = participantJids(participant);
        const jid = ids[0];
        if (!jid || seen.has(jid)) continue;
        seen.add(jid);
        members.push({ jid, ids });
    }
    if (!members.length) throw new Error('WhatsApp returned an empty group member list.');

    if (members.length && typeof sock.presenceSubscribe === 'function') {
        let next = 0;
        const worker = async () => {
            while (next < members.length) {
                const member = members[next++];
                try { await sock.presenceSubscribe(member.jid); } catch (_) {}
            }
        };
        await Promise.all(Array.from({ length: Math.min(20, members.length) }, worker));
        await new Promise(resolve => setTimeout(resolve, 1200));
    }

    const presenceByJid = new Map();
    for (const [jid, state] of Object.entries(global.presenceStore || {})) {
        const key = normalizeJid(jid);
        const current = presenceByJid.get(key);
        if (key && (!current || Number(state?.updatedAt || 0) >= Number(current?.updatedAt || 0))) {
            presenceByJid.set(key, state);
        }
    }

    return {
        metadata,
        members: members.map(member => {
            const state = member.ids
                .map(id => presenceByJid.get(id))
                .filter(Boolean)
                .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0))[0] || null;
            const status = String(state?.status || '').toLowerCase();
            return {
                jid: member.jid,
                online: ['available', 'composing', 'recording', 'paused'].includes(status)
            };
        })
    };
}

async function sendMemberPages(sock, msg, chatJid, title, members) {
    const PAGE_SIZE = 50;
    const pageCount = Math.ceil(members.length / PAGE_SIZE);
    for (let offset = 0; offset < members.length; offset += PAGE_SIZE) {
        const page = members.slice(offset, offset + PAGE_SIZE);
        const lines = page.map((member, index) => {
            const number = offset + index + 1;
            const user = member.jid.split('@')[0];
            return `${number}. @${user}`;
        });
        const pageLabel = pageCount > 1 ? ` — page ${Math.floor(offset / PAGE_SIZE) + 1}/${pageCount}` : '';
        const text = `${title}${pageLabel}\n\n${lines.join('\n')}`;
        await sock.sendMessage(chatJid, { text, mentions: page.map(member => member.jid) }, { quoted: msg });
    }
}

module.exports = {
    name: 'listonline',
    aliases: ['listactive', 'activeusers', 'activemembers'],
    category: 'admin',
    description: 'List every group member whose online presence is visible to the bot',
    usage: '.listonline',
    groupOnly: true,
    adminOnly: true,
    async execute(sock, msg, args, extra) {
        const { from, isGroup, reply, groupName } = extra;
        if (!isGroup) return reply(global.mess?.notgroup || '❌ This command can only be used in groups.');

        try {
            const { metadata, members } = await loadRosterAndPresence(sock, from);
            const onlineMembers = members.filter(member => member.online);
            if (!onlineMembers.length) {
                return reply(`🟡 No members are currently reported online in *${metadata.subject || groupName || 'this group'}*. WhatsApp may hide some members’ presence.`);
            }

            const title = `🟢 *ONLINE MEMBERS — ${metadata.subject || groupName || 'This Group'}*\nCurrently visible online: ${onlineMembers.length}`;
            await sendMemberPages(sock, msg, msg.key?.remoteJid || from, title, onlineMembers);
        } catch (error) {
            console.error('[listonline] failed to load group presence:', error?.message || error);
            return reply('❌ Could not load the full group member list or presence updates.');
        }
    }
};
