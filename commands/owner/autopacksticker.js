"use strict";

// Personal, DM-only sticker collector. State and sticker bytes live in data/,
// which TEDDY-XMD-ULTRA's loader preserves when it updates the bot core.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const ROOT = path.join(__dirname, "..", "..");
const STORE = path.join(ROOT, "data", "autopacksticker");
const MEDIA = path.join(STORE, "stickers");
const STATE_FILE = path.join(STORE, "state.json");
const PACK_SIZE = 60;
const PACK_NAME = "impeccable";
const MAX_STICKER_BYTES = 1024 * 1024;
// Leave breathing room on low-disk hosts (e.g. the 716 MiB panel limit).
const MAX_STORE_BYTES = 200 * 1024 * 1024;
let queue = Promise.resolve();

function serial(task) {
  const next = queue.then(task);
  queue = next.catch(() => {});
  return next;
}
function emptyState() {
  return { version: 1, enabled: false, ownerJid: null, packs: [] };
}
function readState() {
  try {
    const state = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    if (!state || state.version !== 1 || !Array.isArray(state.packs)) {
      throw new Error("unsupported state format");
    }
    return state;
  } catch (error) {
    if (error.code === "ENOENT") return emptyState();
    throw new Error(`Cannot read saved sticker packs: ${error.message}`);
  }
}
function saveState(state) {
  fs.mkdirSync(STORE, { recursive: true });
  const temporary = STATE_FILE + ".tmp";
  fs.writeFileSync(temporary, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(temporary, STATE_FILE);
}
function isPrivateChat(jid) {
  return typeof jid === "string" && /@(s\.whatsapp\.net|lid|hosted\.lid)$/.test(jid);
}
function unwrapMessage(message) {
  let current = message;
  for (let i = 0; i < 8 && current; i++) {
    const wrapper = ["ephemeralMessage", "viewOnceMessage", "viewOnceMessageV2",
      "viewOnceMessageV2Extension", "documentWithCaptionMessage"]
      .find((name) => current[name]?.message);
    if (!wrapper) break;
    current = current[wrapper].message;
  }
  return current;
}
function keyFingerprint(message) {
  const key = message.key || {};
  if (!key.id) return null;
  // Hash the sender/id; don't put somebody's phone number in the saved state.
  return crypto.createHash("sha256")
    .update(`${key.remoteJid}|${key.id}`)
    .digest("hex");
}
function storageBytes(state) {
  return state.packs.reduce((sum, pack) => sum + pack.stickers.reduce(
    (bytes, sticker) => bytes + (sticker.size || 0), 0), 0);
}
function ownerNumber(jid) {
  return String(jid || "").split("@")[0].split(":")[0].replace(/\D/g, "");
}
function isOwnerPrivateCommand(socket, message, context) {
  if (!context?.isOwner || context.isGroup || !isPrivateChat(context.from)) return false;
  if (!message.key?.fromMe) return true; // Handler validated incoming owner JID.
  // A fromMe message in somebody ELSE's DM is not a request by that person.
  const self = ownerNumber(socket.user?.id);
  return ownerNumber(context.from) === self || ownerNumber(context.from) === ownerNumber(context.sender);
}
function packLabel(number) {
  return `${PACK_NAME} (${number})`;
}
function ensureActivePack(state) {
  let pack = state.packs[state.packs.length - 1];
  if (!pack || pack.completedAt || pack.stickers.length >= PACK_SIZE) {
    pack = {
      number: state.packs.length + 1,
      id: crypto.randomBytes(12).toString("hex"),
      createdAt: new Date().toISOString(),
      completedAt: null,
      notified: false,
      stickers: [],
    };
    state.packs.push(pack);
  }
  return pack;
}
async function notifyCompleted(socket, state) {
  if (!isPrivateChat(state.ownerJid)) return;
  for (const pack of state.packs) {
    if (!pack.completedAt || pack.notified) continue;
    try {
      await socket.sendMessage(state.ownerJid, {
        text: `📦 *${packLabel(pack.number)}* is complete — ${PACK_SIZE} stickers saved.\nUse *.autopacksticker list ${pack.number}* to receive the pack.`,
      });
      pack.notified = true;
      saveState(state);
    } catch (error) {
      console.warn("[autopacksticker] completion notification failed:", error.message);
      break; // Try again on the next sticker or owner command.
    }
  }
}

async function captureIncomingSticker(socket, message) {
  const jid = message?.key?.remoteJid;
  if (!message?.message || !isPrivateChat(jid) || message.key.fromMe) return;
  const stickerMessage = unwrapMessage(message.message)?.stickerMessage;
  if (!stickerMessage) return;
  return serial(async () => {
    const state = readState();
    if (!state.enabled || !isPrivateChat(state.ownerJid)) return;
    const fingerprint = keyFingerprint(message);
    if (!fingerprint || state.packs.some((pack) =>
      pack.stickers.some((sticker) => sticker.sourceKey === fingerprint))) return;
    if (storageBytes(state) >= MAX_STORE_BYTES) {
      console.warn("[autopacksticker] storage cap reached; not saving more stickers");
      return;
    }
    const { downloadMediaMessage } = require("@whiskeysockets/baileys");
    const buffer = await downloadMediaMessage(message, "buffer", {}, {
      logger: undefined, reuploadRequest: socket.updateMediaMessage,
    });
    if (!Buffer.isBuffer(buffer) || buffer.length < 12 || buffer.length > MAX_STICKER_BYTES ||
        buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WEBP") {
      console.warn("[autopacksticker] ignored invalid or oversized sticker");
      return;
    }
    if (storageBytes(state) + buffer.length > MAX_STORE_BYTES) return;
    fs.mkdirSync(MEDIA, { recursive: true });
    const file = crypto.randomBytes(16).toString("hex") + ".webp";
    const filePath = path.join(MEDIA, file);
    fs.writeFileSync(filePath, buffer, { flag: "wx", mode: 0o600 });
    try {
      const pack = ensureActivePack(state);
      pack.stickers.push({
        file, size: buffer.length, sourceKey: fingerprint,
        emoji: (stickerMessage.emoji || "🙂").slice(0, 24),
        isAnimated: !!stickerMessage.isAnimated,
        isLottie: false, // Incoming WhatsApp stickers are WebP, not Telegram .tgs.
      });
      if (pack.stickers.length === PACK_SIZE) pack.completedAt = new Date().toISOString();
      saveState(state);
    } catch (error) {
      try { fs.unlinkSync(filePath); } catch {}
      throw error;
    }
    await notifyCompleted(socket, state);
  });
}

async function sendSavedPack(socket, ownerJid, pack) {
  const { createZip, sendPackPayload, rewriteWebpPackExif } = require("../general/stickerpack");
  const { generateMessageID } = require("@whiskeysockets/baileys");
  const packId = generateMessageID();
  const name = packLabel(pack.number);
  const entries = [];
  const metadata = [];
  for (let i = 0; i < pack.stickers.length; i++) {
    const sticker = pack.stickers[i];
    // Never trust filenames from state.json to escape our media directory.
    if (!/^[0-9a-f]{32}\.webp$/.test(sticker.file)) throw new Error("Invalid saved sticker filename");
    const original = fs.readFileSync(path.join(MEDIA, sticker.file));
    const fileName = `${String(i).padStart(3, "0")}_${crypto.randomBytes(8).toString("hex")}.webp`;
    const emojis = [sticker.emoji || "🙂"];
    const webp = await rewriteWebpPackExif(original, {
      packId, packName: name, publisher: "", emojis,
    });
    entries.push({ name: fileName, data: webp });
    metadata.push({
      fileName, isAnimated: !!sticker.isAnimated, isLottie: !!sticker.isLottie,
      emojis, accessibilityLabel: "", mimetype: "image/webp",
    });
  }
  if (!entries.length) throw new Error("This pack is empty");
  return sendPackPayload(socket, ownerJid, {
    meta: {
      stickerPackId: packId, name, publisher: "", stickers: metadata,
      trayIconFileName: `${packId}.png`, stickerPackOrigin: 2, imageDataHash: null,
    },
    zipBuf: createZip(entries), thumbBuf: null,
  }, { name, publisher: "", newPackId: false });
}

module.exports = {
  name: "autopacksticker",
  category: "owner",
  ownerOnly: true,
  privateOnly: true,
  description: "Collect DM stickers into private impeccable packs of 60",
  usage: ".autopacksticker on|off|list [number]|status",
  captureIncomingSticker,
  async execute(socket, message, args, context) {
    if (!isOwnerPrivateCommand(socket, message, context)) {
      return context.reply("🔒 This command is for the owner in a private DM only.");
    }
    const action = (args[0] || "status").toLowerCase();
    try {
      if (action === "on" || action === "off") {
        const state = await serial(async () => {
          const current = readState();
          current.enabled = action === "on";
          if (action === "on") current.ownerJid = context.from;
          saveState(current);
          if (action === "on") await notifyCompleted(socket, current);
          return current;
        });
        return context.reply(state.enabled
          ? `✅ Sticker collection is ON. Incoming DMs will fill *${PACK_NAME}* packs (60 each).`
          : "⏸️ Sticker collection is OFF. Your saved packs remain available.");
      }
      if (action === "status" || (action === "list" && !args[1])) {
        const state = await serial(() => readState());
        if (action === "status") {
          const last = state.packs[state.packs.length - 1];
          return context.reply(`📦 *${PACK_NAME}* collection: ${state.enabled ? "ON" : "OFF"}\n` +
            `Packs: ${state.packs.length} | Current: ${last && !last.completedAt ? `${packLabel(last.number)} (${last.stickers.length}/60)` : "none"}`);
        }
        if (!state.packs.length) return context.reply("📦 No saved packs yet. Use *.autopacksticker on* to start.");
        const lines = state.packs.map((pack) =>
          `${pack.number}. *${packLabel(pack.number)}* — ${pack.stickers.length}/60 ${pack.completedAt ? "✅ complete" : "🟡 collecting"}`);
        return context.reply(`📦 *Saved sticker packs*\n${lines.join("\n")}\n\nUse *.autopacksticker list 1* to receive a pack.`);
      }
      if (action === "list" && /^[1-9]\d*$/.test(args[1]) && !args[2]) {
        const number = Number(args[1]);
        const pack = await serial(() => {
          const state = readState();
          const selected = state.packs[number - 1];
          if (!selected || selected.number !== number) return null;
          return JSON.parse(JSON.stringify(selected)); // snapshot while other DMs arrive
        });
        if (!pack) return context.reply("❌ That pack number does not exist. Use *.autopacksticker list*.");
        await sendSavedPack(socket, context.from, pack);
        return; // Sending the pack is the response; no duplicate chat message.
      }
      return context.reply("Use *.autopacksticker on*, *off*, *status*, *list*, or *list 1*.");
    } catch (error) {
      console.error("[autopacksticker]", error);
      return context.reply(`❌ Sticker pack error: ${error.message}`);
    }
  },
};
