/**
 * label / unlabel — app-state chat labels.
 *
 *   { addChatLabel:    { labelId } }   attach a label to the current chat
 *   { removeChatLabel: { labelId } }   detach it
 *
 * Two things about how this works, both of which surprise people:
 *
 *  - LABELS MUST ALREADY EXIST. WhatsApp does not let a linked device create one;
 *    the label has to be made on the phone first. So this command attaches an
 *    existing label by id, it does not invent one.
 *  - THE ID IS NUMERIC, e.g. `2`. It is not the label's text.
 *
 * Find the id on your phone: Settings -> Chats -> Labels. A linked device cannot
 * enumerate them, so the id has to be supplied explicitly.
 *
 * No lastMessages: label associations are pure metadata.
 */

const { applyChatPatch, explain } = require('../../utils/appState/chatPatch');

// The library exposes the label list on the socket when the fork supports it.
// Every accessor is optional, so each one is probed defensively.
function readLabels(sock) {
    try {
        const raw =
            sock?.labels ||
            sock?.labelList ||
            sock?.store?.labels ||
            null;
        if (!raw) return null;
        if (raw instanceof Map) return [...raw.values()];
        if (Array.isArray(raw)) return raw;
        if (typeof raw === 'object') return Object.values(raw);
        return null;
    } catch (_) {
        return null;
    }
}

function labelIdAndName(entry) {
    if (!entry || typeof entry !== 'object') return null;
    const id = entry.id ?? entry.labelId ?? entry.ID;
    const name = entry.name ?? entry.label ?? entry.text ?? entry.color;
    if (id === undefined || id === null) return null;
    return { id: String(id), name: name === undefined ? '' : String(name) };
}

function usageText(verb) {
    return (
        `*Usage:* \`.${verb} <labelId>\`\n\n` +
        '*Example:* `.label 2`\n\n' +
        '_Labels must be created on your phone first — a linked device cannot make one._\n' +
        '_Find the id on your phone: Settings -> Chats -> Labels._'
    );
}

function makeLabelCommand(shouldAdd) {
    const name = shouldAdd ? 'label' : 'unlabel';
    const op = shouldAdd ? 'addChatLabel' : 'removeChatLabel';

    return {
        name,
        aliases: shouldAdd ? ['addlabel'] : ['removelabel'],
        description: shouldAdd
            ? 'Attach an existing label to this chat (app state)'
            : 'Detach a label from this chat (app state)',
        usage: `.${name} <labelId>`,
        ownerOnly: false,
        groupOnly: false,

        async execute(sock, msg, args, extra = {}) {
            const chatId = extra.from || msg.key?.remoteJid;
            const reply = extra.reply;
            if (!chatId) return reply('❌ Could not resolve this chat.');

            const labelId = String((Array.isArray(args) ? args[0] : args) || '').trim();
            if (!labelId) return reply(usageText(name));

            // Help early with a name instead of an id, which is the usual mistake.
            const known = readLabels(sock);
            if (known) {
                const byName = known
                    .map(labelIdAndName)
                    .filter(Boolean)
                    .find((l) => l.name.toLowerCase() === labelId.toLowerCase());
                if (byName) {
                    return reply(
                        `❌ *"${labelId}" is a label name, not an id.*\n\n` +
                            `Use \`.${name} ${byName.id}\` instead.\n\n` +
                            '_Find the id on your phone: Settings -> Chats -> Labels._',
                    );
                }
            }

            try {
                const result = await applyChatPatch(sock, chatId, { [op]: { labelId } });
                if (!result.ok) return reply(explain(result.reason));

                return reply(shouldAdd ? `🏷️ Label ${labelId} added.` : `🏷️ Label ${labelId} removed.`);
            } catch (err) {
                return reply(
                    `❌ Failed to ${shouldAdd ? 'add' : 'remove'} that label.\n\n_${err?.message || 'unknown error'}_\n\n` +
                        '_If the id is right, check the label still exists on your phone._',
                );
            }
        },
    };
}

module.exports = [makeLabelCommand(true), makeLabelCommand(false)];
