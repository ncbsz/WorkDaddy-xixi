'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseActiveFreeModelNames, listActiveFreeModelNames } = require('../scripts/model-promotions');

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
