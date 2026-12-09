'use strict';

function viewOnceCacheKey(chatId, messageId) {
  return `${String(chatId || '')}\u0000${String(messageId || '')}`;
}

function findCachedViewOnceEntry(cache, chatIds, messageId, now = Date.now()) {
  if (!cache || !messageId || !Array.isArray(chatIds)) return null;

  for (const chatId of new Set(chatIds.filter(value => typeof value === 'string' && value))) {
    const entry = cache.get(viewOnceCacheKey(chatId, messageId));
    if (entry?.expires > now && entry.msg) return entry;
  }

  return null;
}

module.exports = { viewOnceCacheKey, findCachedViewOnceEntry };
