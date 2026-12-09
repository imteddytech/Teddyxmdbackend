const { randomUUID } = require('crypto');

const rawMessage = {
    pollResultSnapshotMessage: {
        name: "🖥️ *SERVER DISK INFO*\n• *Status:* `Online`\n• *Platform:* `LINUX x64`\n\n• *Uptime:* 00:08:20\n• *Disk:* `15.8 GB / 54.9 GB`\n• *Usage:* `28.7%`\n• *Node:* `v21.7.3`",
        pollVotes: [
            { optionName: "ROOT  ·  12.4 GB Free",       optionVoteCount: 62 },
            { optionName: "HOME  ·  3.4 GB Free",        optionVoteCount: 28 },
            { optionName: "DISK  ·  15.8 GB / 54.9 GB",  optionVoteCount: 29 },
            { optionName: "HEAP  ·  829.4 MB / 871.3 MB", optionVoteCount: 95 }
        ],
        pollType: 0,
        contextInfo: {
            stanzaId: "KEITH_MD_DISK_CHECK",
            participant: "0@s.whatsapp.net",
            quotedMessage: {
                extendedTextMessage: {
                    text: "⚡ Keith MD • Server Disk Monitor"
                }
            }
        }
    }
};

const additionalNodes = [];

function cloneBufferSafe(val, seen = new WeakMap()) {
    if (val === null || val === undefined || typeof val !== 'object') return val;
    if (Buffer.isBuffer(val)) return Buffer.from(val);
    if (val instanceof Uint8Array) return Buffer.from(val.buffer, val.byteOffset, val.byteLength);
    if (seen.has(val)) return seen.get(val);
    if (Array.isArray(val)) {
        const arr = [];
        seen.set(val, arr);
        for (const item of val) arr.push(cloneBufferSafe(item, seen));
        return arr;
    }
    const out = {};
    seen.set(val, out);
    for (const k of Object.keys(val)) {
        out[k] = cloneBufferSafe(val[k], seen);
    }
    return out;
}

module.exports = {
    name: 'testsnapshot',
    aliases: ['testpoll', 'snapshot'],
    category: 'general',
    description: 'Relay a raw poll result snapshot message for testing',
    usage: '.testsnapshot',
    ownerOnly: true,

    async execute(sock, msg, args, extra) {
        const chatId = extra.from;
        const reply = extra.reply
            ? (t) => extra.reply(t)
            : (t) => sock.sendMessage(chatId, { text: t }, { quoted: msg });

        try {
            let payload = cloneBufferSafe(rawMessage);
            let customMessageId = sock.generateMessageTag
                ? sock.generateMessageTag()
                : Math.random().toString(36).substring(2, 12).toUpperCase();

            // Handle RichResponse UUID refresh (if applicable)
            const rich = payload?.botForwardedMessage?.message?.richResponseMessage || payload?.richResponseMessage;
            if (rich) {
                const newId = randomUUID();
                customMessageId = newId;

                if (!payload.messageContextInfo) {
                    payload.messageContextInfo = { deviceListMetadata: {}, deviceListMetadataVersion: 2 };
                }
                payload.messageContextInfo.botMetadata = {
                    ...(payload.messageContextInfo.botMetadata || {}),
                    messageDisclaimerText: payload.messageContextInfo.botMetadata?.messageDisclaimerText || '',
                    botResponseId: newId
                };

                const updateUnified = (obj) => {
                    if (!obj || typeof obj !== 'object' || Buffer.isBuffer(obj)) return;
                    if (obj.unifiedResponse?.data) {
                        try {
                            const buf = Buffer.isBuffer(obj.unifiedResponse.data)
                                ? obj.unifiedResponse.data
                                : Buffer.from(String(obj.unifiedResponse.data), 'base64');
                            const parsed = JSON.parse(buf.toString('utf8'));
                            parsed.response_id = newId;
                            obj.unifiedResponse.data = Buffer.from(JSON.stringify(parsed), 'utf8');
                        } catch (_) {}
                    }
                    for (const k of Object.keys(obj)) updateUnified(obj[k]);
                };
                updateUnified(rich);

                if (!payload.botForwardedMessage && !payload.botInvokeMessage) {
                    payload = {
                        messageContextInfo: payload.messageContextInfo,
                        botForwardedMessage: { message: { richResponseMessage: rich } }
                    };
                }
            }

            const relayOptions = { messageId: customMessageId };
            if (Array.isArray(additionalNodes) && additionalNodes.length > 0) {
                relayOptions.additionalNodes = additionalNodes;
            }

            await sock.relayMessage(chatId, payload, relayOptions);

        } catch (err) {
            console.error('testsnapshot error:', err);
            await reply(`❌ ${err.message}`);
        }
    }
};
