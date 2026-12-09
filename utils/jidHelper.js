'use strict';

/**
 * JID Helper Utilities for LID-aware matching.
 *
 * LID ↔ phone mappings are read from and written to SQLite lid_map. Runtime
 * resolution may also learn a mapping from Baileys, message keys, contacts or
 * group metadata, then persists it immediately for later commands/restarts.
 */

const { jidDecode, jidEncode } = require('@whiskeysockets/baileys');
const database = require('../database');

const lidMappingCache = new Map();

function jidUser(value) {
  if (!value) return null;
  const raw = String(value);
  try {
    const decoded = jidDecode(raw);
    if (decoded?.user) return decoded.user.split(':')[0];
  } catch (_) {}
  return raw.split(':')[0].split('@')[0] || null;
}

function jidServer(value) {
  try {
    const server = jidDecode(String(value || ''))?.server;
    return server === 'c.us' ? 's.whatsapp.net' : server || null;
  } catch (_) {
    return null;
  }
}

function isLidJid(value) {
  const server = jidServer(value);
  return server === 'lid' || server === 'hosted.lid';
}

function isPnJid(value) {
  const server = jidServer(value);
  return server === 's.whatsapp.net' || server === 'hosted';
}

function cacheKey(direction, user) {
  return `${direction}:${user}`;
}

function getLidMappingValue(user, direction) {
  const normalizedUser = jidUser(user);
  if (!normalizedUser || !['lidToPn', 'pnToLid'].includes(direction)) return null;

  const key = cacheKey(direction, normalizedUser);
  if (lidMappingCache.has(key)) return lidMappingCache.get(key);

  try {
    const value = database.getLidMap(direction, normalizedUser) || null;
    // Only cache hits. A miss must be re-checked later, because the mapping
    // may be learned after this call (group metadata, Baileys, another module).
    if (value) lidMappingCache.set(key, value);
    return value;
  } catch (_) {
    // The helper can be imported before database.ready; do not cache a startup
    // failure as a permanent missing mapping.
    return null;
  }
}

function rememberLidMapping(lidValue, pnValue) {
  const lidUser = jidUser(lidValue);
  const pnUser = jidUser(pnValue);
  if (!lidUser || !pnUser || lidUser === pnUser) return false;

  try {
    const knownPn = getLidMappingValue(lidUser, 'lidToPn');
    const knownLid = getLidMappingValue(pnUser, 'pnToLid');

    if (knownPn !== pnUser) database.saveLidMap('lidToPn', lidUser, pnUser);
    if (knownLid !== lidUser) database.saveLidMap('pnToLid', pnUser, lidUser);

    lidMappingCache.set(cacheKey('lidToPn', lidUser), pnUser);
    lidMappingCache.set(cacheKey('pnToLid', pnUser), lidUser);
    return true;
  } catch (_) {
    return false;
  }
}

function rememberParticipantLidMapping(participant) {
  if (!participant || typeof participant === 'string') return false;

  const jidValues = [participant.lid, participant.id, participant.userJid].filter(Boolean);
  const lid = jidValues.find(isLidJid);
  const pn = participant.phoneNumber || participant.pn || jidValues.find(isPnJid);
  return lid && pn ? rememberLidMapping(lid, pn) : false;
}

/**
 * Learn a mapping from a message key. Baileys fills participantAlt /
 * remoteJidAlt with the phone JID when the sender is a LID (and the reverse).
 * Call this for every incoming message (attachLidListeners does it for you).
 */
function captureLidFromMessage(msg) {
  const key = msg?.key;
  if (!key) return false;

  const pairs = [
    [key.participant, key.participantAlt || key.participantPn],
    [key.remoteJid, key.remoteJidAlt || key.remotePn],
  ];

  let learned = false;
  for (const [a, b] of pairs) {
    if (!a || !b) continue;
    const lid = [a, b].find(isLidJid);
    const pn = [a, b].find(isPnJid);
    if (lid && pn && rememberLidMapping(lid, pn)) learned = true;
  }
  return learned;
}

/**
 * Keep the lid_map table filled in the background. Call once after the socket
 * is created: attachLidListeners(sock).
 */
function attachLidListeners(sock) {
  if (!sock?.ev || sock.__lidListenersAttached) return;
  sock.__lidListenersAttached = true;

  sock.ev.on('lid-mapping.update', (update) => {
    try {
      for (const item of Array.isArray(update) ? update : [update]) {
        rememberLidMapping(item?.lid, item?.pn || item?.phoneNumber);
      }
    } catch (_) {}
  });

  sock.ev.on('messages.upsert', ({ messages }) => {
    try { for (const m of messages || []) captureLidFromMessage(m); } catch (_) {}
  });

  const learnContacts = (contacts) => {
    try { for (const c of contacts || []) rememberParticipantLidMapping(c); } catch (_) {}
  };
  sock.ev.on('contacts.upsert', learnContacts);
  sock.ev.on('contacts.update', learnContacts);

  const learnGroups = (groups) => {
    try {
      for (const g of groups || []) {
        for (const p of g?.participants || []) rememberParticipantLidMapping(p);
      }
    } catch (_) {}
  };
  sock.ev.on('groups.upsert', learnGroups);
  sock.ev.on('groups.update', learnGroups);
}

/**
 * Normalise a JID (strip device suffix, c.us → s.whatsapp.net).
 * - A LID with a known mapping is converted to its phone JID.
 * - A LID with NO mapping stays a LID. It is never turned into a fake
 *   <lid-digits>@s.whatsapp.net phone JID.
 * - Groups, broadcasts, newsletters etc. keep their own server.
 * - Plain digits with no server are treated as phone numbers.
 */
function normalizeJidWithLid(jid) {
  if (!jid) return jid;

  try {
    const decoded = jidDecode(jid);
    if (!decoded?.user) {
      const user = String(jid).split(':')[0].split('@')[0];
      return user ? `${user}@s.whatsapp.net` : jid;
    }

    let user = decoded.user.split(':')[0];
    let server = decoded.server === 'c.us' ? 's.whatsapp.net' : decoded.server;

    if (server === 'lid' || server === 'hosted.lid') {
      const pnUser = getLidMappingValue(user, 'lidToPn');
      if (pnUser) {
        user = pnUser;
        server = server === 'hosted.lid' ? 'hosted' : 's.whatsapp.net';
      }
    }

    return jidEncode(user, server);
  } catch (_) {
    return jid;
  }
}

function buildComparableIds(jid) {
  if (!jid) return [];

  try {
    const decoded = jidDecode(jid);
    if (!decoded?.user) return [normalizeJidWithLid(jid)].filter(Boolean);

    const user = decoded.user.split(':')[0];
    const server = decoded.server === 'c.us' ? 's.whatsapp.net' : decoded.server;
    const variants = new Set([jidEncode(user, server)]);

    if (server === 's.whatsapp.net' || server === 'hosted') {
      const lidUser = getLidMappingValue(user, 'pnToLid');
      if (lidUser) variants.add(jidEncode(lidUser, server === 'hosted' ? 'hosted.lid' : 'lid'));
    } else if (server === 'lid' || server === 'hosted.lid') {
      const pnUser = getLidMappingValue(user, 'lidToPn');
      if (pnUser) variants.add(jidEncode(pnUser, server === 'hosted.lid' ? 'hosted' : 's.whatsapp.net'));
    }

    return [...variants];
  } catch (_) {
    return [jid];
  }
}

function findParticipant(participants = [], userIds) {
  const targets = (Array.isArray(userIds) ? userIds : [userIds])
    .filter(Boolean)
    .flatMap(buildComparableIds);
  if (!targets.length) return null;

  return participants.find(participant => {
    if (!participant) return false;
    const participantIds = [participant.id, participant.lid, participant.userJid]
      .filter(Boolean)
      .flatMap(buildComparableIds);
    return participantIds.some(id => targets.includes(id));
  }) || null;
}

function resolveTargetJidVariants(jid, groupMetadata) {
  if (!jid) return [];
  const variants = new Set([jid]);
  for (const variant of buildComparableIds(jid)) variants.add(variant);

  if (Array.isArray(groupMetadata?.participants)) {
    const targetUser = jidUser(jid);
    const matched = groupMetadata.participants.find(participant => {
      if (!participant || typeof participant === 'string') return false;
      const ids = [participant.id, participant.lid, participant.userJid].filter(Boolean);
      return ids.includes(jid) || ids.some(value => jidUser(value) === targetUser);
    });
    if (matched) {
      rememberParticipantLidMapping(matched);
      for (const value of [matched.id, matched.lid, matched.userJid, matched.phoneNumber, matched.pn]) {
        if (!value) continue;
        variants.add(String(value).includes('@') ? value : `${value}@s.whatsapp.net`);
      }
      for (const variant of [matched.id, matched.lid, matched.userJid].filter(Boolean).flatMap(buildComparableIds)) {
        variants.add(variant);
      }
    }
  }

  return [...variants].filter(Boolean);
}

async function tryFetchProfilePictureUrl(sock, jid, groupMetadata) {
  const variants = resolveTargetJidVariants(jid, groupMetadata);
  let lastError;
  for (const variant of variants) {
    try {
      const url = await sock.profilePictureUrl(variant, 'image');
      if (url) return { url, jid: variant };
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError) throw lastError;
  return { url: null, jid };
}

function displayUserTag(jid, groupMetadata) {
  if (!jid) return '';
  if (Array.isArray(groupMetadata?.participants)) {
    const targetUser = jidUser(jid);
    const matched = groupMetadata.participants.find(participant => {
      if (!participant || typeof participant === 'string') return false;
      const ids = [participant.id, participant.lid, participant.userJid].filter(Boolean);
      return ids.includes(jid) || ids.some(value => jidUser(value) === targetUser);
    });
    if (matched) {
      rememberParticipantLidMapping(matched);
      const pn = matched.phoneNumber || matched.pn;
      if (pn) return jidUser(pn) || String(pn).split('@')[0];
    }
  }
  return String(jid).split('@')[0];
}

// ───────────── LID → phone lookups (each returns a phone string or null) ─────────────

async function lookupLiveStore(sock, lidUser) {
  try {
    const store = sock?.signalRepository?.lidMapping;
    if (!store?.getPNForLID) return null;
    const pn = await store.getPNForLID(jidEncode(lidUser, 'lid'));
    const pnUser = jidUser(pn);
    if (pnUser) {
      rememberLidMapping(lidUser, pnUser);
      return pnUser;
    }
  } catch (_) {}
  return null;
}

async function lookupViaGroup(sock, lidUser, groupJid, groupMetadata) {
  let meta = groupMetadata;
  if (!Array.isArray(meta?.participants) && groupJid && String(groupJid).endsWith('@g.us')) {
    try { meta = await sock.groupMetadata(groupJid); } catch (_) { meta = null; }
  }
  if (!Array.isArray(meta?.participants)) return null;

  for (const participant of meta.participants) rememberParticipantLidMapping(participant);

  const saved = getLidMappingValue(lidUser, 'lidToPn');
  if (saved) return saved;

  const match = meta.participants.find(p =>
    p && typeof p !== 'string' &&
    [p.id, p.lid, p.userJid].some(value => jidUser(value) === lidUser)
  );
  const pn = match && (match.phoneNumber || match.pn);
  const pnUser = pn ? jidUser(pn) : null;
  if (pnUser) rememberLidMapping(lidUser, pnUser);
  return pnUser;
}

/**
 * Resolve a JID to a phone number (digits only, no server).
 *
 * opts (all optional, they only widen the search):
 *   alt           phone JID the message already carries (msg.key.participantAlt / remoteJidAlt)
 *   groupJid      group the message came from; used to read participant phone numbers
 *   groupMetadata already-fetched metadata for that group
 */
async function resolvePhone(sock, jid, opts = {}) {
  if (!jid) return null;

  // Bare number with no server part
  const raw = String(jid);
  if (!raw.includes('@')) {
    const digits = raw.split(':')[0].replace(/\D/g, '');
    return digits.length >= 7 ? digits : null;
  }

  let decoded;
  try { decoded = jidDecode(raw); } catch (_) { return null; }
  if (!decoded?.user) return null;

  const user = decoded.user.split(':')[0];
  if (!isLidJid(raw)) return user;

  // 1. Saved mapping (SQLite / memory)
  const saved = getLidMappingValue(user, 'lidToPn');
  if (saved) return saved;

  // 2. Phone JID that came with the message itself
  if (opts.alt && isPnJid(opts.alt)) {
    const altUser = jidUser(opts.alt);
    if (altUser) {
      rememberLidMapping(user, altUser);
      return altUser;
    }
  }

  // 3. Baileys' live LID store
  const live = await lookupLiveStore(sock, user);
  if (live) return live;

  // 4. Group participant list (has phoneNumber for LID-addressed groups)
  const viaGroup = await lookupViaGroup(sock, user, opts.groupJid, opts.groupMetadata);
  if (viaGroup) return viaGroup;

  return null;
}

/** Convenience: resolve the sender of a message using everything it carries. */
async function resolveSenderPhone(sock, msg) {
  const key = msg?.key || {};
  const chatId = key.remoteJid;
  const isGroup = String(chatId || '').endsWith('@g.us');
  const sender = isGroup ? key.participant : chatId;
  const alt = isGroup
    ? key.participantAlt || key.participantPn
    : key.remoteJidAlt || key.remotePn;

  return resolvePhone(sock, sender, { alt, groupJid: isGroup ? chatId : null });
}

async function preloadLidResolution(sock, participants, { maxWaitMs = 12_000, intervalMs = 1_500 } = {}) {
  const list = Array.isArray(participants) ? participants : [];
  for (const participant of list) rememberParticipantLidMapping(participant);

  const lidParticipants = list.filter(participant => {
    const id = participant?.id || participant;
    return isLidJid(id);
  });
  if (!lidParticipants.length) return { attempted: 0, resolved: 0 };

  await Promise.all(lidParticipants.map(async participant => {
    try { await sock.presenceSubscribe(participant.id || participant); } catch (_) {}
  }));

  const start = Date.now();
  let resolvedCount = 0;
  while (Date.now() - start < maxWaitMs) {
    const results = await Promise.all(lidParticipants.map(participant =>
      resolvePhone(sock, participant.id || participant, { alt: participant.phoneNumber || participant.pn })
    ));
    resolvedCount = results.filter(Boolean).length;
    if (resolvedCount === lidParticipants.length) break;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }

  return { attempted: lidParticipants.length, resolved: resolvedCount };
}

async function enrichParticipants(sock, participants, { skipAdmins = true } = {}) {
  const list = Array.isArray(participants) ? participants : [];
  const botJid = sock.user?.id || '';
  const botPhone = (await resolvePhone(sock, botJid)) || jidUser(botJid);

  const resolved = await Promise.all(list.map(async participant => {
    rememberParticipantLidMapping(participant);
    let phone = participant.phoneNumber ? jidUser(participant.phoneNumber) : null;
    if (!phone) phone = await resolvePhone(sock, participant.id, { alt: participant.phoneNumber || participant.pn });
    return { ...participant, phone, isUnresolvableLid: !phone };
  }));

  return resolved.filter(participant => {
    const number = participant.phone || jidUser(participant.id);
    if (number === botPhone) return false;
    if (skipAdmins && participant.admin) return false;
    return true;
  });
}

module.exports = {
  jidUser,
  jidServer,
  isLidJid,
  isPnJid,
  getLidMappingValue,
  rememberLidMapping,
  rememberParticipantLidMapping,
  captureLidFromMessage,
  attachLidListeners,
  findParticipant,
  buildComparableIds,
  normalizeJidWithLid,
  resolveTargetJidVariants,
  tryFetchProfilePictureUrl,
  displayUserTag,
  resolvePhone,
  resolveSenderPhone,
  preloadLidResolution,
  enrichParticipants,
};
