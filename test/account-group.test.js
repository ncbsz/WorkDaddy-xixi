'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const lib = require('../scripts/lib');

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wd-account-group-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const accountsDir = path.join(root, 'accounts');
  fs.mkdirSync(accountsDir, { recursive: true });
  fs.writeFileSync(path.join(accountsDir, 'a.info'), '{}');
  fs.writeFileSync(path.join(accountsDir, 'b.info'), '{}');
  return root;
}

test('account group tags persist in meta and reject invalid input', t => {
  const root = fixture(t);
  assert.deepEqual(lib.setAccountGroup(root, { uid: 'a', group: '  常用  ' }), { uid: 'a', group: '常用' });
  const meta = JSON.parse(fs.readFileSync(path.join(root, 'meta.json'), 'utf8'));
  assert.equal(meta.accounts.a.group, '常用');
  // 清空标签保留其他字段
  lib.setAccountNote(root, { uid: 'a', note: '主号' });
  lib.setAccountGroup(root, { uid: 'a', group: '' });
  const cleared = JSON.parse(fs.readFileSync(path.join(root, 'meta.json'), 'utf8'));
  assert.equal(cleared.accounts.a.group, '');
  assert.equal(cleared.accounts.a.note, '主号');
  assert.throws(() => lib.setAccountGroup(root, { uid: 'a', group: 'x'.repeat(25) }), /分组标签/);
  assert.throws(() => lib.setAccountGroup(root, { uid: 'missing', group: 'x' }), /账号不存在/);
  assert.throws(() => lib.setAccountGroup(root, { uid: '../x', group: 'x' }), /无效的账号/);
});

test('account settings snapshot round-trips notes, groups, sort and order mode', t => {
  const root = fixture(t);
  lib.setAccountNote(root, { uid: 'a', note: '主号' });
  lib.setAccountGroup(root, { uid: 'a', group: '常用' });
  lib.setAccountNote(root, { uid: 'b', note: '备号' });
  lib.setAccountGroup(root, { uid: 'b', group: '工作' });
  lib.setAccountOrder(root, { mode: 'fixed', uids: ['b', 'a'] });
  const snapshot = lib.accountSettingsSnapshot(root, ['a', 'b']);
  assert.equal(snapshot.mode, 'fixed');
  assert.equal(snapshot.accounts.a.group, '常用');
  assert.equal(snapshot.accounts.b.note, '备号');
  assert.ok(snapshot.accounts.a.sort > 0 && snapshot.accounts.b.sort > 0);

  // Restore into an empty meta only touches imported accounts.
  const target = fixture(t);
  const restored = lib.restoreAccountSettings(target, snapshot, ['a']);
  assert.equal(restored, 1);
  const meta = JSON.parse(fs.readFileSync(path.join(target, 'meta.json'), 'utf8'));
  assert.equal(meta.accounts.a.group, '常用');
  assert.equal(meta.accounts.a.note, '主号');
  assert.equal(meta.accounts.b, undefined);
  assert.equal(meta.accountOrderMode, 'fixed');
  assert.equal(lib.restoreAccountSettings(target, null, ['a']), 0);
});
