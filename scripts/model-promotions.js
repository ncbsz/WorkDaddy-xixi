'use strict';

// Read WorkBuddy's cached product configuration and return the display names of
// models that are currently free for a limited time.
//
// WorkBuddy stores the signed product config under
// <dataRoot>/cache/acc-product-config-v3-*.json. Its `modelPromotions` array
// describes discounts (badge label, discounted credits/factor, validity window,
// model ids) and `models` maps ids to user-facing names. This module only reads
// that local cache; it never makes a network request and never exposes tokens.

const fs = require('node:fs');
const path = require('node:path');

const CONFIG_CACHE_PATTERN = /^acc-product-config-v3-.*\.json$/i;
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
const MAX_CANDIDATES = 4;

let cache = { key: '', models: [] };
let configuredCache = { key: '', models: [] };

function shanghaiDate(now) {
  return new Date(now + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);
}

function discountIsZero(discount) {
  if (!discount || typeof discount !== 'object') return false;
  const factor = Number(discount.factor);
  if (Number.isFinite(factor) && factor === 0) return true;
  const raw = discount.discountedCredits;
  if (raw === null || raw === undefined) return false;
  const match = String(raw).trim().match(/^-?\d+(?:\.\d+)?/);
  return !!match && Number(match[0]) === 0;
}

function promotionIsFree(promo) {
  return !!(promo && typeof promo === 'object' && promo.enabled !== false && discountIsZero(promo.discount));
}

function promotionIsActive(promo, now) {
  const schedule = promo && promo.schedule && typeof promo.schedule === 'object' ? promo.schedule : {};
  if (schedule.validFrom) {
    const from = Date.parse(schedule.validFrom);
    if (Number.isFinite(from) && now < from) return false;
  }
  if (schedule.validUntil) {
    const until = Date.parse(schedule.validUntil);
    if (Number.isFinite(until) && now >= until) return false;
  }
  const today = shanghaiDate(now);
  for (const matcher of (Array.isArray(promo.matchers) ? promo.matchers : [])) {
    const range = matcher && matcher.date_range;
    if (!range || typeof range !== 'object') continue;
    if (range.start && today < String(range.start)) return false;
    if (range.end && today > String(range.end)) return false;
  }
  return true;
}

function parseActiveFreeModels(config, now) {
  const current = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  if (!config || typeof config !== 'object') return [];
  const namesById = new Map();
  for (const model of (Array.isArray(config.models) ? config.models : [])) {
    if (!model || typeof model !== 'object' || typeof model.id !== 'string' || !model.id) continue;
    const name = typeof model.name === 'string' && model.name.trim() ? model.name.trim() : model.id;
    if (!namesById.has(model.id)) namesById.set(model.id, name);
  }
  const models = [];
  const seenNames = new Set();
  for (const promo of (Array.isArray(config.modelPromotions) ? config.modelPromotions : [])) {
    if (!promotionIsFree(promo) || !promotionIsActive(promo, current)) continue;
    for (const id of (Array.isArray(promo.modelIds) ? promo.modelIds : [])) {
      if (typeof id !== 'string' || !id) continue;
      const name = namesById.get(id) || id;
      if (!name || seenNames.has(name)) continue;
      seenNames.add(name);
      // Several aliases can share one display name (for example Hy4.1 flash);
      // keep the first id, which is the canonical model id the quota API knows.
      models.push({ id, name });
    }
  }
  return models;
}

function parseActiveFreeModelNames(config, now) {
  return parseActiveFreeModels(config, now).map((model) => model.name);
}

// Map POST /v2/chat/rate-limit/progress payloads to per-model remaining quota.
// WorkBuddy reports `percent` as USED percent; status follows its model-quota
// vocabulary: normal | exhausted | pending_auth | authorized.
function normalizeFreeQuotaProgress(payload, requested, now = Date.now()) {
  const out = {};
  if (!payload || typeof payload !== 'object' || Number(payload.code) !== 0) return out;
  const data = payload.data && typeof payload.data === 'object' ? payload.data : null;
  const list = data && Array.isArray(data.models) ? data.models : [];
  const wanted = Array.isArray(requested) && requested.length ? new Set(requested) : null;
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  for (const item of list) {
    if (!item || typeof item.model !== 'string' || !item.model) continue;
    if (wanted && !wanted.has(item.model)) continue;
    const status = typeof item.status === 'string' && item.status.trim() ? item.status.trim() : 'normal';
    const usedRaw = Number(item.percent);
    const used = Number.isFinite(usedRaw) ? Math.max(0, Math.min(100, Math.floor(usedRaw))) : 0;
    const resetRaw = Number(item.reset_at);
    const resetAt = Number.isFinite(resetRaw) && resetRaw > 0 ? resetRaw * 1000 : null;
    // Past the reset time the window has restarted: the client treats the
    // quota as unused (100% left) even before the server sends a fresh record.
    if (resetAt !== null && at >= resetAt) {
      out[item.model] = { remainingPercent: 100, exhausted: false, creditUsing: false, resetAt: null };
      continue;
    }
    const creditUsing = status === 'authorized';
    const exhausted = status === 'exhausted' || status === 'pending_auth' || (status === 'normal' && used >= 100);
    out[item.model] = {
      remainingPercent: exhausted || creditUsing ? 0 : Math.max(0, 100 - used),
      exhausted,
      creditUsing,
      resetAt,
    };
  }
  return out;
}

function candidateCacheFiles(dataRoot) {
  const dir = path.join(String(dataRoot || ''), 'cache');
  let entries = [];
  try { entries = fs.readdirSync(dir); } catch (_) { return []; }
  const files = [];
  for (const name of entries) {
    if (!CONFIG_CACHE_PATTERN.test(name)) continue;
    const file = path.join(dir, name);
    try {
      const stat = fs.statSync(file);
      if (stat.isFile()) files.push({ file, mtimeMs: stat.mtimeMs });
    } catch (_) {}
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files.slice(0, MAX_CANDIDATES).map((item) => item.file);
}

function listActiveFreeModels(dataRoot, options = {}) {
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  try {
    const files = candidateCacheFiles(dataRoot);
    if (!files.length) return [];
    const newest = files[0];
    const mtimeMs = fs.statSync(newest).mtimeMs;
    const key = newest + ':' + mtimeMs + ':' + (options.now === undefined ? '' : 'fixed');
    if (!options.now && cache.key === key) return cache.models.map((model) => ({ ...model }));
    for (const file of files) {
      let config = null;
      try { config = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { continue; }
      if (!config || typeof config !== 'object') continue;
      if (!Array.isArray(config.modelPromotions) || !Array.isArray(config.models)) continue;
      const models = parseActiveFreeModels(config, now);
      if (!options.now) cache = { key, models };
      return models.map((model) => ({ ...model }));
    }
  } catch (_) {}
  return [];
}

function listActiveFreeModelNames(dataRoot, options = {}) {
  return listActiveFreeModels(dataRoot, options).map((model) => model.name);
}

// Full list of cloud model ids/names from the cached product config, used by
// the local model gateway for /v1/models and model-id validation. Local custom
// models (custom-local:*) are excluded because they are not served by the
// WorkBuddy cloud gateway.
function parseConfiguredModels(config) {
  const out = [];
  const seen = new Set();
  for (const model of (Array.isArray(config && config.models) ? config.models : [])) {
    if (!model || typeof model !== 'object' || typeof model.id !== 'string' || !model.id) continue;
    if (/^custom-local:/i.test(model.id)) continue;
    if (seen.has(model.id)) continue;
    seen.add(model.id);
    const name = typeof model.name === 'string' && model.name.trim() ? model.name.trim() : model.id;
    out.push({ id: model.id, name });
  }
  return out;
}

function listConfiguredModels(dataRoot) {
  try {
    const files = candidateCacheFiles(dataRoot);
    if (!files.length) return [];
    const newest = files[0];
    let mtimeMs = 0;
    try { mtimeMs = fs.statSync(newest).mtimeMs; } catch (_) {}
    const key = newest + ':' + mtimeMs;
    if (configuredCache.key === key) return configuredCache.models.map((model) => ({ ...model }));
    for (const file of files) {
      let config = null;
      try { config = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { continue; }
      if (!config || typeof config !== 'object' || !Array.isArray(config.models)) continue;
      const models = parseConfiguredModels(config);
      if (!models.length) continue;
      configuredCache = { key, models };
      return models.map((model) => ({ ...model }));
    }
  } catch (_) {}
  return [];
}

module.exports = {
  CONFIG_CACHE_PATTERN,
  parseActiveFreeModels,
  parseActiveFreeModelNames,
  parseConfiguredModels,
  normalizeFreeQuotaProgress,
  listActiveFreeModels,
  listActiveFreeModelNames,
  listConfiguredModels,
};
