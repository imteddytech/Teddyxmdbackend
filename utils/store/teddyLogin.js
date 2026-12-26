// TEDDY login helpers for .wdp (TEDDY-XMD-ULTRA).
//
// Pairing-code and QR login behaviour:
//   * the number is collected from PAIRING_NUMBER, then a TTY prompt, then the
//     owner/fallback number, and validated before use
//   * the pairing code is formatted XXXX-XXXX and printed with the June console styling
//   * the QR branch renders to the terminal for each distinct ref
//   * the session janitor wipes stale app-state-sync-key files

'use strict';

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { printLog, delay } = require('./teddyAuth');
const { resolveSessionDir } = require('./sessionPath');

function makeChalkFallback() {
    const passthrough = (...args) => args.join(' ');
    return new Proxy(passthrough, {
        get(_t, prop) {
            if (prop === 'level') return 0;
            return new Proxy(passthrough, this);
        },
        apply(_t, _this, args) { return args.join(' '); },
    });
}

let chalk;
try {
    const imported = require('chalk');
    chalk = imported?.default ?? imported;
} catch (_) {
    chalk = makeChalkFallback();
}

// awesome-phonenumber is the preferred validator. Keep the require optional so a
// loader image without it still boots, but prefer it whenever it is present.
let parsePhoneNumber = null;
try {
    ({ parsePhoneNumber } = require('awesome-phonenumber'));
} catch (_) {
    parsePhoneNumber = null;
}

/**
 * June: `phoneNumber.replace(/[^0-9]/g, "")` followed by `parsePhoneNumber("+"+n).valid`.
 * Falls back to an E.164 shape check (8-15 digits, non-zero country code) when the
 * awesome-phonenumber package is not installed in the runtime image.
 */
function isValidPhoneNumber(digits) {
    if (!digits) return false;
    if (typeof parsePhoneNumber === 'function') {
        try {
            return parsePhoneNumber('+' + digits).valid;
        } catch (_) {
            return false;
        }
    }
    return /^[1-9]\d{7,14}$/.test(digits);
}

/**
 * June phone-number sources, in order:
 *   1. config.pairingNumber   (settings.js / PAIRING_NUMBER)
 *   2. process.env.PAIRING_NUMBER
 *   3. readline prompt (only when stdin is a TTY and no pairingNumber is set)
 *   4. config.ownerNumber -> fallbackNumber, when explicitly configured
 *
 * @param {{ pairingNumber?: string, ownerNumber?: string, fallbackNumber?: string }} cfg
 * @param {() => Promise<string>} askForPhoneNumber
 */
async function resolvePhoneNumber(cfg, askForPhoneNumber) {
    let phoneNumber;
    if (cfg.pairingNumber) {
        phoneNumber = cfg.pairingNumber;
    } else if (process.env.PAIRING_NUMBER) {
        phoneNumber = process.env.PAIRING_NUMBER;
    } else if (typeof askForPhoneNumber === 'function') {
        phoneNumber = await askForPhoneNumber(
            chalk.bgBlack(
                chalk.greenBright(
                    'Please type your WhatsApp number 😍\nFormat: 923001234567 (without + or spaces) : ',
                ),
            ),
        );
    } else {
        phoneNumber = cfg.fallbackNumber || cfg.ownerNumber || '';
        if (phoneNumber) printLog('info', 'Using configured fallback phone number.');
    }
    return String(phoneNumber || '').replace(/[^0-9]/g, '');
}

/**
 * June generatePairingCode(): request, format, print.
 * @returns {Promise<boolean>} true when a code was produced
 */
async function requestAndPrintPairingCode(sock, phoneNumber) {
    try {
        let requestPairingCodeResult = await sock.requestPairingCode(phoneNumber);
        requestPairingCodeResult =
            requestPairingCodeResult?.match(/.{1,4}/g)?.join('-') || requestPairingCodeResult;
        console.log(
            chalk.black(chalk.bgGreen('Your Pairing Code : ')),
            chalk.black(chalk.white(requestPairingCodeResult)),
        );
        printLog('success', 'Pairing code generated: ' + requestPairingCodeResult);
        return requestPairingCodeResult || true;
    } catch (err) {
        printLog('error', 'Pairing code request failed: ' + err.message);
        return false;
    }
}

/**
 * June QR branch: `qrcode.toString(qr, { type: 'terminal', small: true })`
 * called for every distinct `qr` when pairing mode is disabled.
 */
async function renderQr(qr, lastQr) {
    if (!qr || qr === lastQr) return lastQr;
    try {
        const qrcode = require('qrcode');
        console.log(
            await qrcode.toString(qr, {
                type: 'terminal',
                small: true,
            }),
        );
    } catch (err) {
        console.log('QR:', qr);
    }
    return qr;
}

/**
 * Removes every file in the session directory except creds.json and
 * app-state-sync-key-* — identical to TEDDY's 180 s janitor pass.
 * Also used right before a pairing retry, where June does the same.
 */
function sweepSessionKeepCore() {
    const dir = resolveSessionDir();
    if (!fs.existsSync(dir)) return { removed: 0, failed: 0 };
    let removed = 0;
    let failed = 0;
    for (const fileName of fs.readdirSync(dir)) {
        if (fileName === 'creds.json') continue;
        if (fileName.startsWith('app-state-sync-key-')) continue;
        try {
            fs.unlinkSync(path.join(dir, fileName));
            removed += 1;
        } catch (_) {
            failed += 1;
        }
    }
    return { removed, failed };
}

/**
 * June removes the effective session directory between pairing attempts,
 * using the same recursive and force flags.
 */
function wipeSessionDir() {
    try {
        fs.rmSync(resolveSessionDir(), { recursive: true, force: true });
        return true;
    } catch (_) {
        return false;
    }
}

/**
 * Builds TEDDY's readline surface:
 *   rl is only created when stdin is a TTY and no PAIRING_NUMBER is configured.
 */
function createPhonePrompt(pairingNumber) {
    let rl = null;
    let rlClosed = false;
    if (process.stdin.isTTY && !pairingNumber) {
        rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout,
        });
        rl.on('close', () => {
            rlClosed = true;
        });
    }
    const askForPhoneNumber = (prompt) => {
        if (rl && !rlClosed) {
            return new Promise((resolve) => rl.question(prompt, resolve));
        }
        return Promise.resolve('');
    };
    const close = () => {
        if (rl && !rlClosed) {
            rl.close();
            rl = null;
        }
    };
    return { askForPhoneNumber, close, isOpen: () => Boolean(rl && !rlClosed) };
}

module.exports = {
    isValidPhoneNumber,
    resolvePhoneNumber,
    requestAndPrintPairingCode,
    renderQr,
    sweepSessionKeepCore,
    wipeSessionDir,
    createPhonePrompt,
    delay,
};
