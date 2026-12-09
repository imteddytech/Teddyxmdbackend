// Decides whether the owner's CONNECTED card should be sent, once per run.
//
// The card is sent from the `connection === 'open'` handler. That handler fires on
// EVERY successful socket open, and the socket reopens often: a 515 restart, a
// network drop, WhatsApp closing an idle stream. Each reopen used to send another
// CONNECTED card into the owner's chat, so a bot up for ten hours could still post
// a fresh "connected" card in the middle of the day — the process had not restarted,
// only the socket had.
//
// The guard that existed before this module suppressed duplicate `open` events on
// the SAME socket, then reset on `close`, which is exactly the case that produces
// the repeat: close → reopen → card.
//
// Rules here:
//   * default: one card per process. Reconnects are logged, not messaged.
//   * everyReconnect: opt back in to a card per socket (TEDDY_WELCOME_EVERY_RECONNECT).
//   * cooldownMs: a floor even in everyReconnect mode, so a flapping connection
//     cannot spam the chat.

'use strict';

function createWelcomeGate({ everyReconnect = false, cooldownMs = 0 } = {}) {
    // null, not 0: with 0 as the sentinel a send at timestamp 0 leaves sentAt
    // falsy and the cooldown check silently passes on the next call.
    let sentAt = null;
    let count = 0;

    return {
        /**
         * @param {number} now  injectable clock, for tests
         * @returns {boolean} true when a card should be sent
         */
        shouldSend(now = Date.now()) {
            const withinCooldown = cooldownMs > 0 && sentAt !== null && now - sentAt < cooldownMs;

            if (everyReconnect) {
                if (withinCooldown) return false;
                sentAt = now;
                count++;
                return true;
            }

            if (count > 0) return false;
            sentAt = now;
            count++;
            return true;
        },

        /** Number of cards this process has been allowed to send. */
        get sentCount() {
            return count;
        },

        /** Force the next call to send — used when the operator re-pairs. */
        reset() {
            sentAt = null;
            count = 0;
        },
    };
}

module.exports = { createWelcomeGate };
