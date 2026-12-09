/**
 * ╔════════════════════════════════════════════════════════╗
 * ║  FILE    : killgc.js                                   ║
 * ║  FEATURE : Kill Group Chat — kick all members & leave  ║
 * ║  SCOPE   : Owner only                                  ║
 * ╚════════════════════════════════════════════════════════╝
 *
 * Usage:
 *   .killgc                              — kick all members in current group, then leave
 *   .killgc https://chat.whatsapp.com/X  — join that group, kick everyone, then leave
 *
 * For the link mode, the bot must already be admin in the target group —
 * this is verified remotely via groupMetadata before any kick attempt.
 * If the bot is not admin, the command aborts with a single error reply.
 */

const path = require('path');
const {
    resolvePhone,
    preloadLidResolution,
    rememberParticipantLidMapping,
    findParticipant,
    jidUser,
} = require(path.join(global.__ROOT__, 'utils', 'jidHelper'));

// Extract invite code from a WhatsApp group link
function extractInviteCode(input) {
    if (!input) return null;
    const m = input.match(/chat\.whatsapp\.com\/([A-Za-z0-9_-]+)/);
    return m ? m[1] : (/^[A-Za-z0-9_-]{10,}$/.test(input.trim()) ? input.trim() : null);
}

// Submit one removal request for the complete target roster. Never report
// success or leave if the server reports that any removal failed.
async function kickAll(sock, groupJid, jids) {
    const result = { removed: [], failed: [] };
    const statusOk = value => String(value?.status ?? '') === '200';
    const jidKey = jid => String(jid || '').trim().toLowerCase().replace(/:\d+(?=@)/, '');
    let responses;
    try {
        responses = await sock.groupParticipantsUpdate(groupJid, jids, 'remove');
    } catch (error) {
        return { removed: [], failed: [...jids], error: error?.message || String(error) };
    }

    const byJid = new Map((Array.isArray(responses) ? responses : [])
        .filter(item => item?.jid)
        .map(item => [jidKey(item.jid), item]));
    for (const jid of jids) {
        if (statusOk(byJid.get(jidKey(jid)))) result.removed.push(jid);
        else result.failed.push(jid);
    }
    return result;
}

// Resolve the bot participant by either its PN or LID identity.
async function findBotParticipant(sock, meta) {
    const participants = Array.isArray(meta?.participants) ? meta.participants : [];
    for (const participant of participants) rememberParticipantLidMapping(participant);

    const user = sock.user || {};
    const identities = [user.id, user.lid, user.phoneNumber].filter(Boolean);
    let botParticipant = findParticipant(participants, identities);
    const botPhone = await resolvePhone(sock, user.id || user.phoneNumber || user.lid, {
        alt: user.phoneNumber,
        groupMetadata: meta,
    });

    if (!botParticipant && botPhone) {
        for (const participant of participants) {
            const phone = participant.phoneNumber || participant.pn ||
                await resolvePhone(sock, participant.id, {
                    alt: participant.phoneNumber || participant.pn,
                    groupMetadata: meta,
                });
            if (phone && jidUser(phone) === jidUser(botPhone)) {
                botParticipant = participant;
                break;
            }
        }
    }

    return { participant: botParticipant, phone: botPhone };
}

async function botIsAdmin(sock, meta) {
    const { participant } = await findBotParticipant(sock, meta);
    return !!participant && (participant.admin === 'admin' || participant.admin === 'superadmin');
}

module.exports = {
    name: 'killgc',
    aliases: ['killgv'],
    category: 'admin',
    description: 'Kick all members from a group and leave. Optionally pass a group link.',
    usage: '.killgc [group link]',
    ownerOnly: true,
    botAdminNeeded: true,

    async execute(sock, msg, args, extra) {
        const replyTo = extra.from;
        const inviteCode = extractInviteCode(args[0]);

        try {
            let targetGroupJid;

            // ── Mode A: group link provided ───────────────────────────────────
            if (inviteCode) {
                try {
                    targetGroupJid = await sock.groupAcceptInvite(inviteCode);
                } catch (joinErr) {
                    const msg406 = joinErr.message?.includes('406') || joinErr.output?.statusCode === 406;
                    if (msg406) {
                        try {
                            const preview = await sock.groupGetInviteInfo(inviteCode);
                            targetGroupJid = preview.id;
                        } catch (_) {
                            return extra.reply('❌ Already in that group but could not resolve its ID.');
                        }
                    } else {
                        return extra.reply(`❌ Could not join group: ${joinErr.message}`);
                    }
                }

                // ── Remote admin check — required before doing anything else ───
                const meta = await sock.groupMetadata(targetGroupJid);
                if (!Array.isArray(meta?.participants) || meta.participants.length === 0) {
                    return extra.reply('❌ Could not load the complete group member list. No members were removed.');
                }
                if (!(await botIsAdmin(sock, meta))) {
                    await sock.groupLeave(targetGroupJid).catch(() => {});
                    return extra.reply('❌ Bot is not admin in that group. Aborting.');
                }

                // Fall through to kick logic below using this meta (skip re-fetch)
                return await runKill(sock, targetGroupJid, meta, replyTo, extra, true);

            // ── Mode B: current group ─────────────────────────────────────────
            } else {
                if (!extra.isGroup) {
                    return extra.reply(
                        '❌ Run this inside a group, or pass a group link:\n' +
                        '`.killgc https://chat.whatsapp.com/XXXX`'
                    );
                }
                targetGroupJid = extra.from;
                const meta = await sock.groupMetadata(targetGroupJid);
                if (!Array.isArray(meta?.participants) || meta.participants.length === 0) {
                    return extra.reply('❌ Could not load the complete group member list. No members were removed.');
                }
                if (!(await botIsAdmin(sock, meta))) {
                    return extra.reply('❌ Bot is not admin in this group. Aborting.');
                }
                return await runKill(sock, targetGroupJid, meta, replyTo, extra, false);
            }

        } catch (error) {
            console.error('[killgc]', error.message);
            await sock.sendMessage(replyTo, { text: `❌ Kill GC failed: ${error.message}` }).catch(() => {});
        }
    }
};

// Shared kick + leave logic, called once admin status is confirmed
async function runKill(sock, targetGroupJid, meta, replyTo, extra, viaLink) {
    const participants = meta?.participants;
    if (!Array.isArray(participants) || participants.length === 0) {
        return extra.reply('❌ Could not load the complete group member list. No members were removed.');
    }
    await preloadLidResolution(sock, participants);

    const { participant: botParticipant, phone: botPhone } = await findBotParticipant(sock, meta);
    if (!botParticipant) {
        if (viaLink) await sock.groupLeave(targetGroupJid).catch(() => {});
        return extra.reply('❌ Could not safely identify the bot in this group. No members were removed.');
    }

    const toKick = [];
    for (const p of participants) {
        const isBot = p === botParticipant || (botPhone && (
            jidUser(p.phoneNumber || p.pn || '') === jidUser(botPhone) ||
            (await resolvePhone(sock, p.id, {
                alt: p.phoneNumber || p.pn,
                groupMetadata: meta,
            })) === botPhone
        ));
        if (isBot) continue;
        const targetJid = [p.id, p.jid, p.phoneNumber, p.pn, p.lid]
            .find(value => typeof value === 'string' && value.includes('@'));
        if (targetJid) toKick.push(targetJid);
    }

    const uniqueToKick = [...new Set(toKick)];
    if (!uniqueToKick.length) {
        await sock.groupLeave(targetGroupJid).catch(() => {});
        return extra.reply('❌ No members to remove.');
    }

    await sock.sendMessage(targetGroupJid, {
        text: `☠️ *Kill GC* — removing *${uniqueToKick.length}* member(s). Goodbye! 👋`,
    });

    const result = await kickAll(sock, targetGroupJid, uniqueToKick);
    if (result.failed.length) {
        const remaining = result.failed.length;
        await extra.reply(
            `⚠️ Removed ${result.removed.length}/${uniqueToKick.length} member(s), but ${remaining} could not be removed. ` +
            'The bot will stay in the group so you can retry.'
        );
        return { removed: result.removed.length, failed: remaining };
    }
    await sock.groupLeave(targetGroupJid);

    if (viaLink) {
        await sock.sendMessage(replyTo, {
            text: `✅ Kicked *${result.removed.length}* from *${meta.subject || targetGroupJid}* and left.`
        });
    }
}
