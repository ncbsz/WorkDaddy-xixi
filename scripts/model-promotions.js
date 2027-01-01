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

let cache = { key: '', names: [] };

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

function parseActiveFreeModelNames(config, now) {
  const current = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  if (!config || typeof config !== 'object') return [];
  const namesById = new Map();
  for (const model of (Array.isArray(config.models) ? config.models : [])) {
    if (!model || typeof model !== 'object' || typeof model.id !== 'string' || !model.id) continue;
    const name = typeof model.name === 'string' && model.name.trim() ? model.name.trim() : model.id;
    if (!namesById.has(model.id)) namesById.set(model.id, name);
  }
  const names = [];
  const seen = new Set();
  for (const promo of (Array.isArray(config.modelPromotions) ? config.modelPromotions : [])) {
    if (!promotionIsFree(promo) || !promotionIsActive(promo, current)) continue;
    for (const id of (Array.isArray(promo.modelIds) ? promo.modelIds : [])) {
      if (typeof id !== 'string' || !id) continue;
      const name = namesById.get(id) || id;
      if (!name || seen.has(name)) continue;
      seen.add(name);
      names.push(name);
    }
  }
  return names;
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

function listActiveFreeModelNames(dataRoot, options = {}) {
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  try {
    const files = candidateCacheFiles(dataRoot);
    if (!files.length) return [];
    const newest = files[0];
    const mtimeMs = fs.statSync(newest).mtimeMs;
    const key = newest + ':' + mtimeMs + ':' + (options.now === undefined ? '' : 'fixed');
    if (!options.now && cache.key === key) return cache.names.slice();
    for (const file of files) {
      let config = null;
      try { config = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { continue; }
      if (!config || typeof config !== 'object') continue;
      if (!Array.isArray(config.modelPromotions) || !Array.isArray(config.models)) continue;
      const names = parseActiveFreeModelNames(config, now);
      if (!options.now) cache = { key, names };
      return names.slice();
    }
  } catch (_) {}
  return [];
}

module.exports = {
  CONFIG_CACHE_PATTERN,
  parseActiveFreeModelNames,
  listActiveFreeModelNames,
};
