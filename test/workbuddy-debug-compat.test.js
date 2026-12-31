'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  parseVersionFromBinary, compareVersions, needsDevDebugShim,
  devAuthFilePath, normalAuthFilePath, prepareLaunchAuth, syncDevAuthToLegacy,
} = require('../scripts/workbuddy-debug-compat.js');
const { getWorkBuddyLaunchEnv } = require('../scripts/workbuddy-launch-env.js');

const sampleAuth = (token) => JSON.stringify({
  account: { uid: 'synthetic-account', nickname: 'demo' },
  auth: { accessToken: token.padEnd(80, 'x') },
});

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-debug-compat-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dataRoot = path.join(dir, '.workbuddy');
  const authDir = path.join(dataRoot, 'auth');
  fs.mkdirSync(authDir, { recursive: true });
  const legacy = path.join(dir, 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info');
  fs.mkdirSync(path.dirname(legacy), { recursive: true });
  const profile = {
    id: 'workbuddy-cn', kind: 'workbuddy', name: 'WorkBuddy',
    dataRoot, authFile: legacy, capabilities: { accounts: true },
  };
  return { dir, dataRoot, authDir, legacy, profile, dataDir: path.join(dir, 'WorkDaddy') };
}

test('debug gate version parsing and threshold', () => {
  assert.equal(parseVersionFromBinary('D:\\WorkBuddy\\versions\\5.14.2\\WorkBuddy-app.exe'), '5.14.2');
  assert.equal(parseVersionFromBinary('C:\\WorkBuddy.exe'), '');
  assert.equal(compareVersions('5.14.2', '5.14.2'), 0);
  assert.equal(compareVersions('5.14.10', '5.14.2'), 1);
  assert.equal(compareVersions('5.13.2', '5.14.2'), -1);
  assert.equal(needsDevDebugShim({ id: 'workbuddy-cn', kind: 'workbuddy', dataRoot: 'C:\\x' },
    'D:\\WorkBuddy\\versions\\5.14.2\\WorkBuddy-app.exe'), true);
  assert.equal(needsDevDebugShim({ id: 'workbuddy-cn', kind: 'workbuddy', dataRoot: 'C:\\x' },
    'D:\\WorkBuddy\\versions\\5.13.2\\WorkBuddy-app.exe'), false);
});

test('launch env injects NODE_ENV=development only for gated WorkBuddy builds', t => {
  const f = fixture(t);
  const inherited = { Path: 'keep', node_env: 'production', NODE_OPTIONS: '--trace-warnings' };
  const gated = getWorkBuddyLaunchEnv(f.profile, f.dataDir, 'win32', inherited,
    { binary: 'D:\\WorkBuddy\\versions\\5.14.2\\WorkBuddy-app.exe' });
  assert.equal(gated.NODE_ENV, 'development');
  assert.deepEqual(Object.keys(gated).filter(name => name.toUpperCase() === 'NODE_ENV'), ['NODE_ENV']);
  assert.equal(gated.NODE_OPTIONS, '--trace-warnings');
  assert.equal(inherited.NODE_ENV, undefined);
  assert.equal(inherited.node_env, 'production');
  const legacy = getWorkBuddyLaunchEnv(f.profile, f.dataDir, 'win32', inherited,
    { binary: 'D:\\WorkBuddy\\versions\\5.13.2\\WorkBuddy-app.exe' });
  assert.equal(Object.hasOwn(legacy, 'NODE_ENV'), false);
  assert.equal(legacy.node_env, 'production');
});

test('launch preparation seeds the dev auth copy from the newest valid login file', t => {
  const f = fixture(t);
  fs.writeFileSync(f.legacy, sampleAuth('legacy'));
  const newNormal = normalAuthFilePath(f.profile);
  fs.writeFileSync(newNormal, sampleAuth('newnormal'));
  const older = Date.now() / 1000 - 30;
  fs.utimesSync(f.legacy, older, older);
  const result = prepareLaunchAuth(f.profile, 'D:\\WorkBuddy\\versions\\5.14.2\\WorkBuddy-app.exe');
  assert.equal(result.shim, true);
  assert.equal(result.seeded, true);
  const dev = devAuthFilePath(f.profile);
  assert.equal(path.basename(dev), 'workbuddy-desktop-dev.info');
  assert.equal(fs.readFileSync(dev, 'utf8'), fs.readFileSync(newNormal, 'utf8'));
  // Running again with dev already newest must not overwrite.
  const again = prepareLaunchAuth(f.profile, 'D:\\WorkBuddy\\versions\\5.14.2\\WorkBuddy-app.exe');
  assert.equal(again.seeded, false);
});

test('dev auth refreshes sync back to legacy and new auth mirrors', t => {
  const f = fixture(t);
  fs.writeFileSync(f.legacy, sampleAuth('stale'));
  const newNormal = normalAuthFilePath(f.profile);
  fs.writeFileSync(newNormal, sampleAuth('stale'));
  const dev = devAuthFilePath(f.profile);
  fs.writeFileSync(dev, sampleAuth('fresh'));
  const future = Date.now() / 1000 + 5;
  fs.utimesSync(dev, future, future);
  const result = syncDevAuthToLegacy(f.profile);
  assert.equal(result.changed, true);
  assert.equal(fs.readFileSync(f.legacy, 'utf8'), fs.readFileSync(dev, 'utf8'));
  assert.equal(fs.readFileSync(newNormal, 'utf8'), fs.readFileSync(dev, 'utf8'));
  // Newer legacy (e.g. official login outside WorkDaddy) must win over older dev copy.
  fs.writeFileSync(f.legacy, sampleAuth('newer-legacy'));
  const newest = Date.now() / 1000 + 20;
  fs.utimesSync(f.legacy, newest, newest);
  syncDevAuthToLegacy(f.profile);
  assert.equal(fs.readFileSync(f.legacy, 'utf8'), sampleAuth('newer-legacy'));
});

test('source wiring covers launch, switch mirror and daemon dev-auth watcher', () => {
  const root = path.join(__dirname, '..', 'scripts');
  const launcher = fs.readFileSync(path.join(root, 'win-launcher.js'), 'utf8');
  const daemon = fs.readFileSync(path.join(root, 'daemon.js'), 'utf8');
  const lib = fs.readFileSync(path.join(root, 'lib.js'), 'utf8');
  assert.match(launcher, /getWorkBuddyLaunchEnv\(PROFILE, DATA_DIR, process\.platform, process\.env, \{ binary: wb, log \}\)/);
  assert.match(daemon, /getWorkBuddyLaunchEnv\(PROFILE, DATA_DIR, process\.platform, process\.env, \{ binary: command, log \}\)/);
  assert.match(daemon, /syncDevAuthToLegacy\(PROFILE, log\)/);
  assert.match(lib, /devAuthFilePath\(profile\)/);
});
