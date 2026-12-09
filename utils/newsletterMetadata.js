/**
 * Channel metadata straight from WhatsApp, independent of the Baileys build.
 *
 * Why this exists: WhatsApp sometimes answers the w:mex metadata query with a
 * BINARY body instead of the GraphQL JSON envelope. Whether that body can be
 * read depends on the installed library version (junexbaileys >= 1.1.8 decodes
 * it; older builds return the channel id only, or throw). Doing the query and
 * the decoding here means `.cinfo` and `.jid` behave the same on every build,
 * including official @whiskeysockets/baileys.
 *
 * Extracted from the live payload WhatsApp sent on 2026-11-29 (586 bytes):
 *
 *   04 <jid> <creation ts> <ts> "ACTIVE" <clock> <name> <ts> <picture path>
 *   <description> <ts> <invite code> <subscribers> PREVIEW <VERIFIED|UNVERIFIED>
 *
 * Every field is anchored and optional: whatever cannot be found is left out
 * rather than guessed.
 */

const MEX_QUERY_ID = '6563316087068696'; // QueryIds.METADATA
const MEX_PATH = 'xwa2_newsletter'; // XWAPaths.xwa2_newsletter_metadata
const S_WHATSAPP_NET = 's.whatsapp.net';
const PICTURE_HOST = 'https://pps.whatsapp.net';
const INVITE_LENGTH = 23;

function normalizeNewsletterJid(value) {
  const jid = String(value || '').trim();
  if (!jid) return jid;
  return jid.endsWith('@newsletter') ? jid : `${jid}@newsletter`;
}

/** Bytes >= 0x20 belong to a text run; control bytes split runs. */
function binaryTextRuns(bytes) {
  const runs = [];
  let current = [];
  for (const byte of bytes) {
    if (byte >= 0x20) {
      current.push(byte);
    } else {
      if (current.length) runs.push(Buffer.from(current).toString('utf8'));
      current = [];
    }
  }
  if (current.length) runs.push(Buffer.from(current).toString('utf8'));
  return runs.filter(run => run.length > 0);
}

/** Best-effort decode of a binary newsletter metadata payload. */
function decodeNewsletterMetadata(content) {
  try {
    const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
    const runs = binaryTextRuns(bytes);
    if (!runs.length) return null;

    const text = runs.join('\n');
    const idMatch = text.match(/(\d{15,20})@newsletter/);
    if (!idMatch) return null;

    const metadata = { id: `${idMatch[1]}@newsletter` };

    const state = text.match(/\b(ACTIVE|SUSPENDED|GEOSUSPENDED|UPDATING)\b/);
    if (state) metadata.state = state[1];

    // microsecond timestamps; the first one is the channel creation time
    const created = text.match(/(1[6-9]\d{14})/);
    if (created) metadata.creation_time = Math.floor(Number(created[1]) / 1_000_000);

    const previewRunIndex = runs.findIndex(run => run.startsWith('PREVIEW'));
    const subscribersRaw = previewRunIndex > 0
      ? (runs[previewRunIndex - 1].match(/(\d+)$/) || [])[1]
      : undefined;
    if (subscribersRaw) metadata.subscribers = Number(subscribersRaw);

    const verificationRun = previewRunIndex !== -1 ? runs[previewRunIndex + 1] : undefined;
    const verification = verificationRun && verificationRun.match(/^(VERIFIED|UNVERIFIED)/);
    if (verification) metadata.verification = verification[1];

    // invite codes have a fixed length; neighbouring numeric fields can be glued on
    const inviteRaw = (text.match(/0029[0-9A-Za-z]{19,}/) || [])[0];
    if (inviteRaw) {
      metadata.invite = subscribersRaw && inviteRaw.length > INVITE_LENGTH && inviteRaw.endsWith(subscribersRaw)
        ? inviteRaw.slice(0, -subscribersRaw.length)
        : inviteRaw.slice(0, INVITE_LENGTH);
    }

    const pictureStart = text.indexOf('/m1/v/t24/');
    if (pictureStart !== -1) {
      const nameRun = runs.find(run => run.includes('/m1/v/t24/')) || '';
      const withoutClock = nameRun.replace(/^\d{10}/, '').replace(/^\uFFFD+/, '');
      const name = (withoutClock.split(/(?<!\d)\d{16}(?!\d)/)[0] || '').replace(/\uFFFD/g, '').trim();
      if (name && name.length <= 120 && !/[@\n]|newsletter/i.test(name)) metadata.name = name;

      const params = [...text.slice(pictureStart, pictureStart + 500).matchAll(/[?&][A-Za-z_]+=[A-Za-z0-9\-_.%]+/g)];
      const lastParam = params[params.length - 1];
      let pictureEnd = lastParam ? pictureStart + lastParam.index + lastParam[0].length : -1;

      if (pictureEnd > pictureStart) {
        let directPath = text.slice(pictureStart, pictureEnd);
        const glued = directPath.match(/^(.*[?&][A-Za-z_]+=\d+)([A-Z]{3,})$/);
        if (glued) {
          directPath = glued[1];
          pictureEnd = pictureStart + directPath.length;
        }
        metadata.picture = { directPath, url: `${PICTURE_HOST}${directPath}` };

        const inviteIndex = metadata.invite ? text.indexOf(metadata.invite) : -1;
        const boundary = inviteIndex > pictureEnd ? inviteIndex : text.length;
        const description = text
          .slice(pictureEnd, boundary)
          .replace(/\d{16}$/, '')
          .replace(/\uFFFD/g, '')
          .trim();
        if (description && description.length < 500) metadata.description = description;
      }
    }

    return metadata;
  } catch (_) {
    return null;
  }
}

/** First child node with the given tag (Baileys node shape). */
function findChild(node, tag) {
  const content = node && node.content;
  if (!Array.isArray(content)) return null;
  return content.find(child => child && child.tag === tag) || null;
}

function parseJsonBody(body) {
  try {
    const text = Buffer.isBuffer(body) ? body.toString('utf8') : String(body);
    if (!text || text[0] !== '{') return null;
    const data = JSON.parse(text);
    const response = data && data.data ? data.data[MEX_PATH] : null;
    if (!response) return null;
    if (Array.isArray(data.errors) && data.errors.length) return null;
    return response;
  } catch (_) {
    return null;
  }
}

/**
 * Ask WhatsApp for channel metadata and normalise the answer.
 * @param {object} sock connected Baileys socket
 * @param {'invite'|'jid'} type
 * @param {string} key invite code or @newsletter JID
 * @returns {Promise<object>} metadata with at least `id`
 */
async function fetchNewsletterMetadata(sock, type, key) {
  const variables = {
    fetch_creation_time: true,
    fetch_full_image: true,
    fetch_viewer_metadata: true,
    input: {
      key: type === 'jid' ? normalizeNewsletterJid(key) : String(key).trim(),
      type: String(type).toUpperCase()
    }
  };

  let lastError = null;

  // 1. ask WhatsApp ourselves so the answer never depends on the library build
  if (typeof sock.query === 'function') {
    try {
      const iq = {
        tag: 'iq',
        attrs: {
          id: typeof sock.generateMessageTag === 'function'
            ? sock.generateMessageTag()
            : `${Date.now()}${Math.floor(Math.random() * 1000)}`,
          type: 'get',
          to: S_WHATSAPP_NET,
          xmlns: 'w:mex'
        },
        content: [
          {
            tag: 'query',
            attrs: { query_id: MEX_QUERY_ID },
            content: Buffer.from(JSON.stringify({ variables }), 'utf8')
          }
        ]
      };

      const node = await sock.query(iq);
      const child = findChild(node, 'result');
      const body = child && child.content;

      if (body) {
        const fromJson = parseJsonBody(body);
        if (fromJson && fromJson.id) {
          return { ...fromJson, id: normalizeNewsletterJid(fromJson.id) };
        }

        const decoded = decodeNewsletterMetadata(body);
        // Any payload can carry a channel id — a 45-byte join ack does. Only
        // accept a decode that actually looks like metadata, otherwise we would
        // report the id of whichever channel was joined last.
        const looksLikeMetadata = decoded && decoded.id
          && (decoded.name || decoded.subscribers || decoded.invite || decoded.picture || decoded.description);
        if (looksLikeMetadata) return decoded;
      }

      lastError = new Error('unexpected response structure');
    } catch (error) {
      lastError = error;
    }
  }

  // 2. fall back to whatever the installed library can make of it
  if (typeof sock.newsletterMetadata === 'function') {
    try {
      const meta = await sock.newsletterMetadata(type, key);
      if (meta && meta.id) return { ...meta, id: normalizeNewsletterJid(meta.id) };
    } catch (error) {
      lastError = lastError || error;
    }
  }

  throw lastError || new Error('could not read the channel metadata');
}

module.exports = {
  fetchNewsletterMetadata,
  decodeNewsletterMetadata,
  binaryTextRuns,
  normalizeNewsletterJid,
  MEX_QUERY_ID,
  MEX_PATH
};
