'use strict';

const path = require('path');

/**
 * Resolve the one on-disk directory used by all WhatsApp auth consumers.
 *
 * TEDDY_SESSION_DIR may be absolute or relative to the process working directory.
 * Without an override, keep the deployment-compatible default of <cwd>/session.
 */
function resolveSessionDir() {
    const configured = String(process.env.TEDDY_SESSION_DIR || '').trim();
    return path.resolve(configured || path.join(process.cwd(), 'session'));
}

module.exports = { resolveSessionDir };
