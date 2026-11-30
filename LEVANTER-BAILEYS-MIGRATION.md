# Levanter Baileys migration

TEDDY-XMD now uses the exact Levanter Baileys fork commit pinned by the supplied Levanter source:

- Package: `baileys`
- Git commit: `9ef6bfeaf63700166016f389c4158afa0816df39`
- Source: `https://bitbucket.org/lyfe00011/baileys.git`

The fork is loaded with dynamic `import()` at startup because Levanter loads it as an ES module. Existing Teddy command modules use `utils/baileys-bridge.js`, which exposes the loaded module namespace after bootstrap. The bridge also supplies compatibility fallbacks for `jidEncode`, `generateMessageIDV2`, and `getDevice` where the Levanter loader does not re-export those helpers; device detection safely reports `unknown` when the fork does not provide it.

## Install

Use Node.js 20 and npm 10 as required by this project. Install dependencies from the project root with `npm install`. If Bitbucket requests authentication, configure access to the fork repository on the hosting environment; do not paste credentials into source files or commit them.

## Verification

The source migration was checked for JavaScript syntax, unresolved old package imports, dependency declaration consistency, and ZIP integrity. A live WhatsApp connection, authentication handshake, message send/receive, media download/upload, group operations, and all command flows cannot be verified without installing the private Git dependency and pairing a real WhatsApp session.

## View Once command correction

The `.vv` and `.vv2` handlers resolve the full original `WebMessageInfo` captured at `messages.upsert`, pass that complete message to Levanter Baileys' exported `downloadMediaMessage(..., 'buffer', ...)`, and upload the decrypted result as a normal image, video, or audio message. They do not try to decrypt the reduced `contextInfo.quotedMessage` preview or a display-only `ExtendedTextMessage` wrapper, either of which may lack the media key. They no longer treat a resolved `relayMessage()` call as proof of delivery. `.vv2` preserves the bot's actual JID server (`@s.whatsapp.net` or `@lid`) and removes only a device suffix, instead of forcibly converting every identity to a phone-number JID. The success reaction/message is sent only after `sendMessage()` returns an outgoing message key.

This has been syntax-checked and exercised with a mocked Baileys `downloadMediaMessage` and send socket for both `.vv` (current chat) and `.vv2` (bot DM). Live WhatsApp delivery still needs to be verified on the deployment because the fork could not be installed/reached from this environment.
