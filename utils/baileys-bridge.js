'use strict';

const crypto = require('crypto');
const namespace = global.__TEDDY_BAILEYS__;

if (!namespace) {
  throw new Error(
    'Levanter Baileys has not been initialized. Start the bot with node index.js so the ESM bootstrap can load it first.'
  );
}

// Keep the ESM namespace intact while filling a few helpers that Levanter's
// own compatibility loader does not re-export but Teddy used from WhiskeySockets.
const baileys = { ...namespace };

if (typeof baileys.jidEncode !== 'function') {
  baileys.jidEncode = (user, server, device, agent) => {
    if (user == null || server == null) throw new TypeError('jidEncode requires user and server');
    const devicePart = device == null ? '' : `:${device}${agent == null ? '' : `_${agent}`}`;
    return `${user}${devicePart}@${server}`;
  };
}

if (typeof baileys.generateMessageIDV2 !== 'function') {
  baileys.generateMessageIDV2 = () => `3EB0${crypto.randomBytes(10).toString('hex').toUpperCase()}`;
}

if (typeof baileys.getDevice !== 'function') {
  // Device attribution is not exposed by the Levanter loader; keep the command
  // safe and explicit instead of throwing on every lookup.
  baileys.getDevice = () => 'unknown';
}

module.exports = baileys;
