'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseActiveFreeModelNames, listActiveFreeModelNames, parseActiveFreeModels, normalizeFreeQuotaProgress } = require('../scripts/model-promotions');

function sampleConfig() {
  return {
    models: [
      { id: 'hy4.1-flash', name: 'Hy4.1 flash' },
      { id: 'hy4.1flashctrl', name: 'Hy4.1 flash' },
      { id: 'hy4flash-exp', name: 'Hy4.1 flash' },
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash' },
      { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash' },
      { id: 'deepseek-v4-flash', name: 'Deepseek-V4-Flash' },
    ],
    modelPromotions: [
      { id: 'night', enabled: true, badge: { label: 'x' }, kind: 'discount', modelIds: ['deepseek-v4-flash'] },
      {
        id: 'hy4', enabled: true, kind: 'discount',
        discount: { discountedCredits: '0x', factor: 0, displayMode: 'replace' },
        modelIds: ['hy4.1-flash', 'hy4.1flashctrl', 'hy4flash-exp'],
        schedule: { validFrom: '2026-12-01T00:00:00+08:00', validUntil: '2027-02-01T00:00:00+08:00' },
        matchers: [{ date_range: { start: '2026-12-01', end: '2027-01-31' } }],
      },
      {
        id: 'ds', enabled: true, kind: 'discount',
        discount: { discountedCredits: '0x', factor: 0 },
        modelIds: ['deepseek-v4.1-flash'],
        schedule: { validFrom: '2026-12-31T08:00:00+08:00', validUntil: '2027-01-15T00:00:00+08:00' },
      },
      {
        id: 'glm', enabled: true, kind: 'discount',
        discount: { discountedCredits: '0x', factor: 0 },
        modelIds: ['glm-5.3-flash'],
        schedule: { validFrom: '2026-12-31T08:00:00+08:00', validUntil: '2027-01-15T00:00:00+08:00' },
      },
      {
        id: 'disabled', enabled: false, kind: 'discount',
        discount: { discountedCredits: '0x', factor: 0 },
        modelIds: ['deepseek-v4-flash'],
        schedule: { validUntil: '2099-01-01T00:00:00Z' },
      },
    ],
  };
}

test('lists only active free promotions with display names and dedupes aliases', () => {
  const now = Date.parse('2027-01-01T20:00:00+08:00');
  assert.deepEqual(parseActiveFreeModelNames(sampleConfig(), now), [
    'Hy4.1 flash', 'DeepSeek-V4.1-Flash', 'GLM-5.3-Flash',
  ]);
  // 夜间折扣（无 discount 字段）与 disabled 条目永不出现。
  assert.ok(!parseActiveFreeModelNames(sampleConfig(), now).includes('Deepseek-V4-Flash'));
});

test('drops promotions once their validity window ends or before it starts', () => {
  const before = Date.parse('2026-12-30T12:00:00+08:00');
  assert.deepEqual(parseActiveFreeModelNames(sampleConfig(), before), ['Hy4.1 flash']);
  const after = Date.parse('2027-01-15T00:00:01+08:00');
  assert.deepEqual(parseActiveFreeModelNames(sampleConfig(), after), ['Hy4.1 flash']);
  const expired = Date.parse('2027-02-01T00:00:01+08:00');
  assert.deepEqual(parseActiveFreeModelNames(sampleConfig(), expired), []);
});

test('reads the newest product-config cache file from dataRoot/cache', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wd-promotions-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cacheDir = path.join(root, 'cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  const older = path.join(cacheDir, 'acc-product-config-v3-1-aaa.json');
  const newer = path.join(cacheDir, 'acc-product-config-v3-2-bbb.json');
  fs.writeFileSync(older, JSON.stringify({ models: [], modelPromotions: [] }));
  fs.writeFileSync(newer, JSON.stringify(sampleConfig()));
  const oldTime = new Date('2027-01-01T00:00:00Z');
  fs.utimesSync(older, oldTime, oldTime);
  const now = Date.parse('2027-01-01T20:00:00+08:00');
  assert.deepEqual(listActiveFreeModelNames(root, { now }), [
    'Hy4.1 flash', 'DeepSeek-V4.1-Flash', 'GLM-5.3-Flash',
  ]);
  // 无缓存目录或无有效文件时返回空列表，不抛错。
  assert.deepEqual(listActiveFreeModelNames(path.join(root, 'missing'), { now }), []);
});

test('keeps one canonical model id per display name for quota queries', () => {
  const now = Date.parse('2027-01-01T20:00:00+08:00');
  assert.deepEqual(parseActiveFreeModels(sampleConfig(), now), [
    { id: 'hy4.1-flash', name: 'Hy4.1 flash' },
    { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash' },
    { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash' },
  ]);
});

test('normalizes quota progress for the current account from used percent and status', () => {
  const payload = {
    code: 0,
    data: {
      models: [
        { model: 'hy4.1-flash', percent: 0, reset_at: 0, status: 'normal' },
        { model: 'deepseek-v4.1-flash', percent: 85, reset_at: 1798889379, status: 'normal' },
        { model: 'glm-5.3-flash', percent: 100, reset_at: 1798889379, status: 'exhausted' },
        { model: 'other-model', percent: 0, reset_at: 0, status: 'normal' },
      ],
    },
  };
  // 固定一个早于 reset_at 的时间点，避免真实时间越过 2027-01-02 的重置时刻后
  // 触发自动重置分支，导致用例随时间失效。
  const quotas = normalizeFreeQuotaProgress(payload, ['hy4.1-flash', 'deepseek-v4.1-flash', 'glm-5.3-flash'], 1798880000000);
  assert.deepEqual(Object.keys(quotas).sort(), ['deepseek-v4.1-flash', 'glm-5.3-flash', 'hy4.1-flash']);
  assert.equal(quotas['hy4.1-flash'].remainingPercent, 100);
  assert.equal(quotas['hy4.1-flash'].exhausted, false);
  assert.equal(quotas['deepseek-v4.1-flash'].remainingPercent, 15);
  assert.equal(quotas['deepseek-v4.1-flash'].resetAt, 1798889379000);
  assert.equal(quotas['glm-5.3-flash'].remainingPercent, 0);
  assert.equal(quotas['glm-5.3-flash'].exhausted, true);
  // pending_auth / authorized follow the client's model-quota vocabulary.
  const pending = normalizeFreeQuotaProgress({ code: 0, data: { models: [{ model: 'm1', percent: 30, reset_at: 4102444800, status: 'pending_auth' }] } }, ['m1']);
  assert.equal(pending.m1.exhausted, true);
  assert.equal(pending.m1.remainingPercent, 0);
  const auth = normalizeFreeQuotaProgress({ code: 0, data: { models: [{ model: 'm2', percent: 0, reset_at: 0, status: 'authorized' }] } }, ['m2']);
  assert.equal(auth.m2.creditUsing, true);
  assert.equal(auth.m2.exhausted, false);
  // Once reset_at has passed the window restarted: 100% left again.
  const rolled = normalizeFreeQuotaProgress({ code: 0, data: { models: [{ model: 'm3', percent: 100, reset_at: 1000, status: 'exhausted' }] } }, ['m3'], 1000 * 1000);
  assert.deepEqual(rolled.m3, { remainingPercent: 100, exhausted: false, creditUsing: false, resetAt: null });
  // Invalid / failed payloads yield an empty map instead of throwing.
  assert.deepEqual(normalizeFreeQuotaProgress(null, ['m1']), {});
  assert.deepEqual(normalizeFreeQuotaProgress({ code: 1, data: { models: [] } }, ['m1']), {});
});
