// Reading SESSION_ID out of .env.
//
// This is deliberately more forgiving than `line.startsWith('SESSION_ID=')`.
// That strict form is what made a configured handle look unconfigured: a panel
// operator editing .env by hand writes any of
//
//   SESSION_ID=TEDDY-XMD~abc123
//   SESSION_ID = TEDDY-XMD~abc123
//   SESSION_ID="TEDDY-XMD~abc123"
//   export SESSION_ID='TEDDY-XMD~abc123'   # pasted from the site
//
// and every one of those but the first was read as "no SESSION_ID". The bot then
// drew the login menu over a handle that was sitting in the file all along.
//
// Parsing only — no validation of the handle here, no I/O beyond reading a file,
// so it can be tested directly.

'use strict';

const fs = require('fs');

const LINE = /^\s*(?:export\s+)?SESSION_ID\s*=\s*(.*)$/i;

/** Extract SESSION_ID from the text of a .env file. '' when absent. */
function readSessionIdFromText(text) {
    if (typeof text !== 'string' || !text) return '';
    // Strip a UTF-8 BOM: a file re-saved by a Windows editor starts with it, and
    // the first key on line 1 would otherwise never match.
    const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);

    for (const line of lines) {
        if (/^\s*#/.test(line)) continue;
        const m = LINE.exec(line);
        if (!m) continue;

        // Order matters: a trailing comment is stripped first, otherwise the
        // closing quote of "'TEDDY-XMD~abc'  # pasted" is no longer at the end and
        // survives as junk in the handle.
        const value = m[1]
            .replace(/\s+#.*$/, '')
            .trim()
            .replace(/^["']|["']$/g, '')
            .trim();

        if (value) return value;
    }
    return '';
}

/** Read SESSION_ID from a .env path. '' when the file or key is missing. */
function readSessionIdFromEnvFile(envPath) {
    try {
        if (!envPath || !fs.existsSync(envPath)) return '';
        return readSessionIdFromText(fs.readFileSync(envPath, 'utf8'));
    } catch (_) {
        return '';
    }
}

module.exports = { readSessionIdFromText, readSessionIdFromEnvFile, LINE };
