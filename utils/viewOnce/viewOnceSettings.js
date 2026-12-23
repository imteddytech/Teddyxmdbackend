'use strict';

const database = require('../../database');

const SETTING_KEY = 'viewOnceDeliveryMode';
const AUTO_ENABLED_KEY = 'autoViewOnceEnabled';
const DEFAULT_MODE = 'private';
const MODES = new Set(['private', 'public']);

function getDeliveryMode() {
  try {
    const stored = String(database.getBotSetting(SETTING_KEY) || '').toLowerCase();
    return MODES.has(stored) ? stored : DEFAULT_MODE;
  } catch (_) {
    return DEFAULT_MODE;
  }
}

function setDeliveryMode(mode) {
  const normalized = String(mode || '').toLowerCase();
  if (!MODES.has(normalized)) {
    throw new TypeError('View-once delivery mode must be private or public');
  }
  database.setBotSetting(SETTING_KEY, normalized);
  return normalized;
}

function getAutoViewOnceEnabled() {
  try {
    const stored = database.getBotSetting(AUTO_ENABLED_KEY);
    return stored == null ? true : (stored === true || stored === 1 || String(stored).toLowerCase() === 'true');
  } catch (_) {
    return true;
  }
}

function setAutoViewOnceEnabled(enabled) {
  const normalized = Boolean(enabled);
  database.setBotSetting(AUTO_ENABLED_KEY, normalized);
  return normalized;
}

module.exports = {
  getDeliveryMode,
  setDeliveryMode,
  getAutoViewOnceEnabled,
  setAutoViewOnceEnabled,
  DEFAULT_MODE,
};
