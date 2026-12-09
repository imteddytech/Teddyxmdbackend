'use strict';

/**
 * Hide local filesystem paths in this process's stdout/stderr, including
 * console.*, Node warnings and stack traces. This does NOT change paths used
 * internally by ffmpeg, fs, or child processes. External supervisor output
 * and children with inherited stdio are outside this process's control.
 */
const INSTALLED = Symbol.for('junex.log-path-redaction.installed');

function redactText(value) {
    return String(value)
        // file:// URLs need their own pass: plain / matching avoids :// URLs.
        .replace(/file:\/\/{2,}[^\s"'<>\x00-\x1f]+/gi, '[path]')
        // Windows drive paths, including stack locations (C:\\...:12:3).
        .replace(/\b[A-Za-z]:[\\/][^\s"'<>\x00-\x1f]+/g, '[path]')
        // Quoted POSIX paths can contain spaces.
        .replace(/(["'])\/(?:[^"'\n\r]+)\1/g, '$1[path]$1')
        // Bare absolute POSIX paths. Exclude URL slashes and fractions.
        .replace(/(?<![A-Za-z0-9:/.])\/[A-Za-z0-9._~@%+\-]+(?:\/[A-Za-z0-9._~@%+\-]+)*/g, '[path]');
}

function installOn(stream) {
    if (stream[INSTALLED]) return;
    const original = stream.write;
    stream.write = function (chunk, encoding, callback) {
        if (typeof chunk === 'string') {
            return original.call(this, redactText(chunk), encoding, callback);
        }
        if (Buffer.isBuffer(chunk)) {
            const text = chunk.toString('utf8');
            // Preserve non-text/binary output rather than corrupting it.
            if (Buffer.from(text, 'utf8').equals(chunk)) {
                return original.call(this, Buffer.from(redactText(text), 'utf8'), encoding, callback);
            }
        }
        return original.apply(this, arguments);
    };
    stream[INSTALLED] = true;
}

function install() {
    installOn(process.stdout);
    installOn(process.stderr);
}

module.exports = { redactText, install };
