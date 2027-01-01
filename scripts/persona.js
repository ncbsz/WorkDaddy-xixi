'use strict';

// Only an explicit repair or shared-mode source selection imports a legacy profile.
// Metadata returned to the renderer never includes identity or memory contents.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { replaceFileWithRetry } = require('./atomic-file-write');
const IDENTITY_FILES = ['IDENTITY.md', 'USER.md', 'SOUL.md', 'MEMORY.md'];
const PERSONA_FILES = [...IDENTITY_FILES, 'workspace-state.json', 'BOOTSTRAP.md'];
const MAX_FILE_SIZE = 20 * 1024 * 1024;
const PERSONA_MODES = ['unset', 'shared', 'independent'];
const MEMORY_FILE_SUFFIX = '_memory.md';
const SHARED_MEMORY_FILE = 'shared-memory.md';
const MAX_MEMORY_PROFILE_SIZE = 4 * 1024 * 1024;

function validUid(uid) { return typeof uid === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(uid); }
// Enterprise persona directory naming is owned by WorkBuddy. Never project a
// WorkDaddy backup id into its filesystem or guess a personal directory.
function scopedAccount(accounts = [], uid) {
  return accounts.find(account => String(account.uid) === String(uid) && account.rawUid && account.rawUid !== account.uid);
}
function personaDir(root, uid) {
  if (!validUid(uid)) throw new Error('账号格式无效');
  return path.join(resolveTrustedRoot(root), `user-${uid}-personal`);
}
// WorkBuddy 的长期记忆（设置 → 管理记忆 / User Memory Profile）按账号保存在
// <dataRoot>/memory/<uid>_memory.md；不能随 persona 目录一起复制，需单独映射并改写 uid。
function memoryProfileFile(root, uid) {
  if (!validUid(uid)) throw new Error('账号格式无效');
  const file = path.join(resolveTrustedRoot(root), 'memory', `${uid}${MEMORY_FILE_SUFFIX}`);
  assertSafePath(file);
  return file;
}
function sharedMemoryProfileFile(backupRoot) {
  const file = path.join(resolveTrustedRoot(backupRoot), 'persona', SHARED_MEMORY_FILE);
  assertSafePath(file);
  return file;
}
function readTextSnapshot(file, label, maxSize) {
  assertSafePath(file);
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) throw new Error(`${label}必须为普通文件`);
    if (stat.size > maxSize) throw new Error(`${label}过大，未执行同步`);
    return { text: fs.readFileSync(file, 'utf8'), mode: stat.mode & 0o777 };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}
function parseMemoryProfile(text, fallbackUid) {
  if (typeof text !== 'string') return null;
  const clean = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  let data = null;
  const raw = clean.match(/<!--\s*RAW_JSON_START\s*\n([\s\S]*?)\nRAW_JSON_END\s*-->/);
  if (raw) {
    try {
      const parsed = JSON.parse(raw[1]);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.memoryBlock === 'string') data = parsed;
    } catch (_) { /* fall back to markdown fields */ }
  }
  const versionMatch = clean.match(/^>\s*Version:\s*(\d+)/m);
  const updatedMatch = clean.match(/^>\s*Last updated:\s*(.+)$/m);
  if (!data) {
    const block = clean.match(/##\s*Memory Block\s*\n+([\s\S]*?)\n+\s*---/);
    if (!block) return null;
    data = { uid: String(fallbackUid || ''), memoryBlock: block[1].trim(),
      version: versionMatch ? parseInt(versionMatch[1], 10) : 0,
      updatedAt: updatedMatch ? updatedMatch[1].trim() : '' };
  }
  const version = Number(data.version !== undefined ? data.version : (versionMatch ? versionMatch[1] : 0));
  const updatedAt = typeof data.updatedAt === 'string' && data.updatedAt ? data.updatedAt : (updatedMatch ? updatedMatch[1].trim() : '');
  return { data, memoryBlock: String(data.memoryBlock || ''), version: Number.isFinite(version) && version >= 0 ? version : 0, updatedAt };
}
function renderMemoryProfile(profile, targetUid) {
  if (!profile || typeof profile !== 'object') throw new Error('长期记忆档案无效');
  const updatedAt = profile.updatedAt || new Date().toISOString();
  const version = Number.isFinite(Number(profile.version)) && Number(profile.version) >= 0 ? Number(profile.version) : 0;
  const data = { ...(profile.data || {}), uid: String(targetUid), memoryBlock: String(profile.memoryBlock || ''), version, updatedAt };
  return `# User Memory Profile\n> Last updated: ${updatedAt}\n> Version: ${version}\n\n## Memory Block\n\n${data.memoryBlock}\n\n---\n\n<!-- RAW_JSON_START\n${JSON.stringify(data, null, 2)}\nRAW_JSON_END -->\n`;
}
function readAccountMemorySource(options, uid) {
  if (!uid || !validUid(uid)) return null;
  if (!options.accounts.some(a => String(a.uid) === String(uid)) || scopedAccount(options.accounts, uid)) return null;
  const file = memoryProfileFile(options.dataRoot, uid);
  const snap = readTextSnapshot(file, '长期记忆档案', MAX_MEMORY_PROFILE_SIZE);
  if (!snap) return null;
  const profile = parseMemoryProfile(snap.text, uid);
  // WorkBuddy 可能把档案周期写回空 Version 0；空档案不能当来源，否则会把空内容
  // 传播给其它账号并覆盖共享基准。返回 null 以便回退到共享基准副本。
  if (!profile || !String(profile.memoryBlock || '').trim()) return null;
  return { uid: String(uid), raw: snap.text, profile, fromAccount: true };
}
function readSwitchMemorySource(options, primaryUid) {
  const accountSource = readAccountMemorySource(options, primaryUid);
  if (accountSource) return accountSource;
  try {
    const snap = readTextSnapshot(sharedMemoryProfileFile(options.backupRoot), '共享长期记忆档案', MAX_MEMORY_PROFILE_SIZE);
    if (!snap) return null;
    const profile = parseMemoryProfile(snap.text, '');
    if (!profile || !String(profile.memoryBlock || '').trim()) return null;
    return { raw: snap.text, profile, fromAccount: false };
  } catch (_) { return null; }
}
// 固定主账号的长期记忆档案同步：目标账号副本整体替换为 Memory Block + RAW_JSON（uid 改写为目标账号），
// 主账号自身不改写；同时保留一份共享基准快照，主账号档案暂不可用时用于回退。
function applySharedMemoryProfile(options, memorySource) {
  const { dataRoot, backupRoot, targetUid } = options;
  const noop = { changed: false, rollback() {} };
  if (!memorySource || !memorySource.profile || !String(memorySource.profile.memoryBlock || '').trim()) return noop;
  const targetFile = memoryProfileFile(dataRoot, targetUid);
  const before = readTextSnapshot(targetFile, '长期记忆档案', MAX_MEMORY_PROFILE_SIZE);
  const sourceIsTarget = memorySource.fromAccount && String(memorySource.uid) === String(targetUid);
  const targetText = sourceIsTarget && before ? before.text : renderMemoryProfile(memorySource.profile, targetUid);
  const targetChanged = targetText !== (before ? before.text : null);
  const canonicalFile = sharedMemoryProfileFile(backupRoot);
  const canonicalBefore = readTextSnapshot(canonicalFile, '共享长期记忆档案', MAX_MEMORY_PROFILE_SIZE);
  const canonicalText = memorySource.fromAccount ? memorySource.raw : null;
  const canonicalChanged = canonicalText !== null && canonicalText !== (canonicalBefore ? canonicalBefore.text : null);
  if (!targetChanged && !canonicalChanged) return noop;
  if (targetChanged && before && options.skipTargetBackup !== true) {
    backupPersonaDirectory(backupRoot, `${targetUid}-memory`, { [path.basename(targetFile)]: before });
  }
  if (canonicalChanged && canonicalBefore) {
    backupPersonaDirectory(backupRoot, 'shared-memory', { [path.basename(canonicalFile)]: canonicalBefore });
  }
  // WorkBuddy 可能在备份期间写入（例如目标账号的云端记忆同步），检测到变化时中止。
  if (targetChanged) {
    const currentTarget = readTextSnapshot(targetFile, '长期记忆档案', MAX_MEMORY_PROFILE_SIZE);
    if ((currentTarget ? currentTarget.text : null) !== (before ? before.text : null)) throw new Error('目标长期记忆档案已变化，请重试');
  }
  if (canonicalChanged) {
    const currentCanonical = readTextSnapshot(canonicalFile, '共享长期记忆档案', MAX_MEMORY_PROFILE_SIZE);
    if ((currentCanonical ? currentCanonical.text : null) !== (canonicalBefore ? canonicalBefore.text : null)) throw new Error('共享长期记忆档案已变化，请重试');
  }
  let targetTouched = false;
  let canonicalTouched = false;
  function rollback() {
    try {
      if (targetTouched) {
        if (before) replaceFileWithRetry(targetFile, before.text, before.mode || 0o600);
        else fs.rmSync(targetFile, { force: true });
      }
      if (canonicalTouched) {
        if (canonicalBefore) replaceFileWithRetry(canonicalFile, canonicalBefore.text, canonicalBefore.mode || 0o600);
        else fs.rmSync(canonicalFile, { force: true });
      }
    } catch (_) { throw new Error('长期记忆同步失败且回滚未完成，请从 WorkDaddy 的 persona 备份目录恢复'); }
  }
  try {
    if (targetChanged) {
      fs.mkdirSync(path.dirname(targetFile), { recursive: true, mode: 0o700 });
      targetTouched = true;
      (options.replaceFile || replaceFileWithRetry)(targetFile, targetText, 0o600);
    }
    if (canonicalChanged && canonicalText !== null) {
      fs.mkdirSync(path.dirname(canonicalFile), { recursive: true, mode: 0o700 });
      canonicalTouched = true;
      replaceFileWithRetry(canonicalFile, canonicalText, 0o600);
    }
  } catch (error) { rollback(); throw error; }
  return { changed: targetChanged, rollback };
}
function usableMemoryText(text) {
  const profile = parseMemoryProfile(text, '');
  return !!(profile && String(profile.memoryBlock || '').trim());
}
// WorkBuddy 在共享模式下可能把当前账号的 `<uid>_memory.md` 周期性写回空档案
// （Version 0、无 Memory Block）。这里只在目标档案已不可用时从固定主账号恢复：
// 不改写带有有效内容的账号档案，也不为被覆盖的空档案重复生成备份。
function restoreSharedMemoryProfile(options) {
  const settings = readPersonaSettings(options.backupRoot);
  if (settings.mode !== 'shared') return { skipped: true, reason: 'mode' };
  const accounts = Array.isArray(options.accounts) ? options.accounts : [];
  const targetUid = String(options.targetUid || '');
  if (!validUid(targetUid) || scopedAccount(accounts, targetUid)) return { skipped: true, reason: 'target' };
  if (!accounts.some(a => String(a.uid) === targetUid)) return { skipped: true, reason: 'unknown-account' };
  const primaryUid = String(settings.primaryUid || settings.activeUid || '');
  if (!primaryUid) return { skipped: true, reason: 'primary' };
  let targetSnap = null;
  try { targetSnap = readTextSnapshot(memoryProfileFile(options.dataRoot, targetUid), '长期记忆档案', MAX_MEMORY_PROFILE_SIZE); }
  catch (_) { return { skipped: true, reason: 'unreadable' }; }
  if (targetSnap && usableMemoryText(targetSnap.text)) return { skipped: true, reason: 'target-has-content' };
  let source = null;
  try { source = readSwitchMemorySource(options, primaryUid); } catch (_) { source = null; }
  if (!source || !source.profile || !String(source.profile.memoryBlock || '').trim()) return { skipped: true, reason: 'no-source' };
  const result = applySharedMemoryProfile({ ...options, targetUid, skipTargetBackup: true }, source);
  return { restored: !!result.changed, rollback: result.rollback };
}
function assertSafePath(file) {
  let cursor = path.resolve(file);
  for (;;) {
    try { if (fs.lstatSync(cursor).isSymbolicLink()) throw new Error('个性化设置路径不能包含符号链接'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
}
function snapshot(dir) {
  assertSafePath(dir);
  const result = {};
  for (const name of PERSONA_FILES) {
    const file = path.join(dir, name);
    assertSafePath(file);
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile()) throw new Error('个性化设置必须为普通文件');
      if (stat.size > MAX_FILE_SIZE) throw new Error('个性化设置文件过大，未执行复制');
      result[name] = { text: fs.readFileSync(file, 'utf8'), mode: stat.mode & 0o777 };
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return result;
}
function stateOf(files) {
  if (!files['workspace-state.json']) return {};
  try {
    const value = JSON.parse(files['workspace-state.json'].text);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch (_) {}
  throw new Error('个性化设置状态文件无效，请先手动检查');
}
function fingerprint(files) { return crypto.createHash('sha256').update(JSON.stringify(files)).digest('hex'); }
function nonempty(files, name) { return !!(files[name] && files[name].text.trim()); }
function usableSource(files) {
  // A partial/template source must never suppress the official onboarding.
  // 新版客户端可能保留 BOOTSTRAP.md 且不再写 onboardingCompletedAt；已有非空
  // MEMORY.md 同样说明账号完成了初始化（与 inspectPersona 的 initialized 判定一致）。
  return ['IDENTITY.md', 'USER.md', 'SOUL.md'].every(name => nonempty(files, name)) &&
    (!files['BOOTSTRAP.md'] || !!stateOf(files).onboardingCompletedAt || nonempty(files, 'MEMORY.md'));
}
function scopedLayout(root) {
  root = resolveTrustedRoot(root);
  assertSafePath(root);
  const marker = path.join(root, 'storage/device/global/user-data-migration.json');
  assertSafePath(marker);
  try {
    const stat = fs.statSync(marker);
    if (stat.size > MAX_FILE_SIZE) throw new Error('迁移状态文件过大');
    const data = JSON.parse(fs.readFileSync(marker, 'utf8'));
    if (data && data.migrationItems && data.migrationItems.persona) return true;
  } catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
  try {
    return fs.readdirSync(root).some(name => /^user-[A-Za-z0-9_-]{1,128}-personal$/.test(name) && fs.lstatSync(path.join(root, name)).isDirectory());
  } catch (error) { if (error.code !== 'ENOENT') throw error; return false; }
}
function inspectPersona(options) {
  const { dataRoot, targetUid, accounts = [] } = options;
  if (scopedAccount(accounts, targetUid)) return { uid: targetUid, status: 'unsupported', eligible: false, sources: [] };
  const dir = personaDir(dataRoot, targetUid);
  if (!accounts.some(a => String(a.uid) === targetUid)) throw new Error('账号不存在');
  if (!scopedLayout(dataRoot)) return { uid: targetUid, status: 'legacy', eligible: false, sources: [] };
  const files = snapshot(dir);
  const state = stateOf(files);
  let status;
  if (state.onboardingCompletedAt || nonempty(files, 'MEMORY.md')) status = 'initialized';
  else if (files['BOOTSTRAP.md']) status = 'bootstrap';
  else if (IDENTITY_FILES.some(name => nonempty(files, name))) status = 'partial';
  else status = fs.existsSync(dir) ? 'empty' : 'missing';
  const revision = fingerprint(files);
  if (status === 'initialized' || status === 'partial') return { uid: targetUid, status, eligible: false, sources: [], revision };
  const sources = [];
  for (const account of accounts) {
    const uid = String(account.uid);
    if (!validUid(uid) || uid === targetUid || uid === 'legacy' || scopedAccount(accounts, uid)) continue;
    const sourceFiles = snapshot(personaDir(dataRoot, uid));
    if (usableSource(sourceFiles)) sources.push({ uid, nickname: String(account.nickname || uid), files: IDENTITY_FILES.filter(name => nonempty(sourceFiles, name)) });
  }
  const legacyFiles = snapshot(resolveTrustedRoot(dataRoot));
  if (usableSource(legacyFiles)) sources.push({ uid: 'legacy', nickname: '升级前共用的设置', files: IDENTITY_FILES.filter(name => nonempty(legacyFiles, name)) });
  return { uid: targetUid, status, eligible: ['missing', 'empty', 'bootstrap'].includes(status) && sources.length > 0, sources, revision };
}

// Configured client/backup roots may be redirected (for example an AppData
// junction). Resolve only the trusted root, including a not-yet-created suffix;
// account directories and files inside it still reject links.
function resolveTrustedRoot(root) {
  let cursor = path.resolve(root);
  const missing = [];
  for (;;) {
    try { return path.join(fs.realpathSync(cursor), ...missing); }
    catch (error) {
      const parent = path.dirname(cursor);
      if (error.code !== 'ENOENT' || parent === cursor) throw error;
      missing.unshift(path.basename(cursor));
      cursor = parent;
    }
  }
}
function personaSettingsFile(backupRoot) {
  const file = path.join(resolveTrustedRoot(backupRoot), 'persona', 'settings.json');
  assertSafePath(file);
  return file;
}
function normalizePersonaSettings(value) {
  if (!value || !PERSONA_MODES.includes(value.mode) || typeof value.noticeDismissed !== 'boolean') throw new Error('个性化设置无效');
  if (value.mode !== 'shared') {
    return { mode: value.mode, noticeDismissed: value.noticeDismissed, activeUid: null, primaryUid: null };
  }
  if (!validUid(value.activeUid)) throw new Error('个性化设置无效');
  // 1.6.3 及以前的设置没有 primaryUid：沿用 activeUid 作为初始主账号，等用户在面板重新选择。
  const primaryUid = value.primaryUid === undefined || value.primaryUid === null ? value.activeUid : value.primaryUid;
  if (!validUid(primaryUid)) throw new Error('个性化设置无效');
  return { mode: 'shared', noticeDismissed: value.noticeDismissed, activeUid: value.activeUid, primaryUid };
}
function readPersonaSettings(backupRoot) {
  try {
    const file = personaSettingsFile(backupRoot), stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > MAX_FILE_SIZE) throw new Error('invalid');
    return normalizePersonaSettings(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch (error) {
    if (error.code === 'ENOENT') return { mode: 'unset', noticeDismissed: false, activeUid: null };
    throw new Error('个性化设置无法读取，请检查 WorkDaddy 的 persona 目录');
  }
}
function writePersonaSettings(backupRoot, value) {
  const settings = normalizePersonaSettings(value);
  const file = personaSettingsFile(backupRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  replaceFileWithRetry(file, JSON.stringify(settings, null, 2) + '\n', 0o600);
  return settings;
}
function dismissPersonaNotice(backupRoot) {
  return writePersonaSettings(backupRoot, { ...readPersonaSettings(backupRoot), noticeDismissed: true });
}
function sharedPersonaDir(backupRoot) {
  const dir = path.join(resolveTrustedRoot(backupRoot), 'persona', 'shared');
  assertSafePath(dir);
  return dir;
}
function listPersonaSources({ dataRoot, accounts = [] }) {
  const sources = [];
  for (const account of [...accounts.filter(a => a.uid !== 'legacy'), { uid: 'legacy', nickname: '升级前共用的设置' }]) {
    const uid = String(account.uid || '');
    if (!validUid(uid) || scopedAccount(accounts, uid)) continue;
    const files = snapshot(uid === 'legacy' ? resolveTrustedRoot(dataRoot) : personaDir(dataRoot, uid));
    const available = usableSource(files);
    if (uid === 'legacy' && !available) continue;
    sources.push({ uid, nickname: String(account.nickname || uid), available,
      ...(available ? { files: IDENTITY_FILES.filter(name => nonempty(files, name)), revision: fingerprint(files) }
        : { unavailableReason: '未设置' }) });
  }
  return sources;
}
function backupPersonaDirectory(backupRoot, label, original) {
  const dir = path.join(resolveTrustedRoot(backupRoot), 'persona', 'backups', label,
    `${Date.now()}-${crypto.randomBytes(6).toString('hex')}`);
  assertSafePath(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of Object.keys(original)) fs.writeFileSync(path.join(dir, name), original[name].text, { mode: 0o600, flag: 'wx' });
}
// A single canonical copy is projected into WorkBuddy's required per-account files.
// WorkBuddy can edit the active projection; the switch seam captures it before auth changes.
function applySharedPersona(options, sourceFiles, settings) {
  const { dataRoot, backupRoot, targetUid } = options;
  if (!usableSource(sourceFiles)) throw new Error('来源个性化设置尚未完成，请先完成个性化设置');
  const targetDir = personaDir(dataRoot, targetUid);
  const sharedDir = sharedPersonaDir(backupRoot);
  const originalTarget = snapshot(targetDir), originalShared = snapshot(sharedDir);
  const targetState = stateOf(originalTarget);
  const completedState = { ...targetState, version: targetState.version || 1,
    onboardingCompletedAt: targetState.onboardingCompletedAt || new Date().toISOString() };
  const identity = Object.fromEntries(IDENTITY_FILES.filter(name => sourceFiles[name]).map(name => [name, sourceFiles[name]]));
  const nextTarget = { ...identity, 'workspace-state.json': { text: JSON.stringify(completedState, null, 2) + '\n', mode: 0o600 } };
  const settingsFile = personaSettingsFile(backupRoot);
  const oldSettings = fs.existsSync(settingsFile) ? fs.readFileSync(settingsFile, 'utf8') : null;
  const plans = [
    { dir: sharedDir, before: originalShared, after: identity, label: 'shared' },
    { dir: targetDir, before: originalTarget, after: nextTarget, label: targetUid },
  ].map(plan => ({ ...plan, existed: fs.existsSync(plan.dir), names: PERSONA_FILES.filter(name =>
    (plan.before[name] && plan.before[name].text) !== (plan.after[name] && plan.after[name].text)) }));
  for (const plan of plans) if (plan.names.length) backupPersonaDirectory(backupRoot, plan.label, plan.before);
  // Do not overwrite files WorkBuddy changed during backup creation.
  if (fingerprint(snapshot(options.sourceDir)) !== fingerprint(sourceFiles)) throw new Error('来源个性化设置已变化，请重试');
  for (const plan of plans) if (fingerprint(snapshot(plan.dir)) !== fingerprint(plan.before)) throw new Error('个性化设置已变化，请重试');
  const touched = [];
  let settingsTouched = false;
  function rollback() {
    try {
      for (const plan of touched.slice().reverse()) {
        for (const name of plan.names) {
          const file = path.join(plan.dir, name);
          if (plan.before[name]) replaceFileWithRetry(file, plan.before[name].text, plan.before[name].mode);
          else fs.rmSync(file, { force: true });
        }
        if (!plan.existed && !fs.readdirSync(plan.dir).length) fs.rmdirSync(plan.dir);
      }
      if (settingsTouched) {
        if (oldSettings === null) fs.rmSync(settingsFile, { force: true });
        else replaceFileWithRetry(settingsFile, oldSettings, 0o600);
      }
    } catch (_) { throw new Error('共享失败且回滚未完成，请从 WorkDaddy 的 persona/backups 目录恢复'); }
  }
  try {
    for (const plan of plans) {
      if (!plan.names.length) continue;
      fs.mkdirSync(plan.dir, { recursive: true, mode: 0o700 });
      touched.push(plan);
      for (const name of plan.names) {
        const file = path.join(plan.dir, name);
        assertSafePath(file);
        if (plan.after[name]) (options.replaceFile || replaceFileWithRetry)(file, plan.after[name].text, 0o600);
        else fs.rmSync(file, { force: true });
      }
    }
    settingsTouched = true;
    writePersonaSettings(backupRoot, settings);
  } catch (error) { rollback(); throw error; }
  return { changed: plans.some(plan => plan.names.length), rollback };
}
function configurePersona(options) {
  const settings = readPersonaSettings(options.backupRoot);
  if (options.mode === 'shared' && scopedAccount(options.accounts, options.currentUid)) throw new Error('企业身份的个性化目录尚未确认，暂不支持共享个性化');
  if (!['shared', 'independent'].includes(options.mode)) throw new Error('个性化模式无效');
  if (options.mode === 'independent') {
    return { settings: writePersonaSettings(options.backupRoot, { mode: 'independent', noticeDismissed: true, activeUid: null, primaryUid: null }), changed: false };
  }
  // 已开启共享且未更换主账号：保持现有主账号与基准副本不变。
  if (settings.mode === 'shared' && !options.sourceUid) return { settings, changed: false };
  if (!options.accounts.some(a => String(a.uid) === options.currentUid)) throw new Error('当前账号不存在');
  if (!scopedLayout(options.dataRoot)) throw new Error('当前版本尚未启用独立个性化目录，无需开启共享');
  const source = listPersonaSources(options).find(a => a.uid === options.sourceUid && a.available);
  if (!source) throw new Error('请选择可用的个性化设置来源');
  if (!options.revision || source.revision !== options.revision) throw new Error('来源个性化设置已变化，请重新选择');
  const sourceDir = source.uid === 'legacy' ? resolveTrustedRoot(options.dataRoot) : personaDir(options.dataRoot, source.uid);
  const files = snapshot(sourceDir);
  if (fingerprint(files) !== options.revision) throw new Error('来源个性化设置已变化，请重新选择');
  // 主账号用于固定个性化来源；旧版共用设置没有对应账号，以当前账号作为主账号。
  const primaryUid = source.uid === 'legacy' ? String(options.currentUid) : String(source.uid);
  const next = { mode: 'shared', noticeDismissed: true, activeUid: String(options.currentUid), primaryUid };
  const memorySource = readAccountMemorySource(options, primaryUid);
  const result = applySharedPersona({ ...options, sourceDir, targetUid: options.currentUid }, files, next);
  let memoryResult;
  try {
    memoryResult = applySharedMemoryProfile({ ...options, targetUid: options.currentUid }, memorySource);
  } catch (error) { result.rollback(); throw error; }
  return { settings: next, changed: !!result.changed || !!memoryResult.changed };
}
function syncSharedPersonaForSwitch(options) {
  const settings = readPersonaSettings(options.backupRoot);
  if (settings.mode !== 'shared') return { skipped: true };
  const targetUid = String(options.targetUid);
  // Enterprise identities never own a directory WorkDaddy may project into.
  if (scopedAccount(options.accounts, targetUid)) return { skipped: true };
  if (!options.accounts.some(a => String(a.uid) === targetUid)) throw new Error('目标账号不存在');
  const primaryUid = String(settings.primaryUid || settings.activeUid || '');
  // 固定主账号为唯一来源：其他账号上的修改不作为同步来源，只读取主账号目录。
  // 主账号是企业身份、已被删除或文件尚未完成时，退回最近一次共享基准副本，避免阻断切换。
  let sourceDir = '';
  let files = null;
  if (primaryUid && validUid(primaryUid) && options.accounts.some(a => String(a.uid) === primaryUid) && !scopedAccount(options.accounts, primaryUid)) {
    sourceDir = personaDir(options.dataRoot, primaryUid);
    files = snapshot(sourceDir);
  }
  if (!files || !usableSource(files)) {
    sourceDir = sharedPersonaDir(options.backupRoot);
    files = snapshot(sourceDir);
    // Without any trustworthy shared copy the switch must still succeed: leave
    // the target projection untouched until a source is selected again.
    if (!usableSource(files)) return { skipped: true, reason: 'source-changed' };
  }
  const next = { ...settings, activeUid: targetUid, primaryUid: primaryUid || settings.primaryUid };
  const memorySource = readSwitchMemorySource(options, primaryUid);
  const personaResult = applySharedPersona({ ...options, sourceDir }, files, next);
  let memoryResult;
  try {
    memoryResult = applySharedMemoryProfile(options, memorySource);
  } catch (error) { personaResult.rollback(); throw error; }
  return {
    changed: !!personaResult.changed || !!memoryResult.changed,
    memorySynced: !!memorySource,
    rollback() {
      try { memoryResult.rollback(); } finally { personaResult.rollback(); }
    },
  };
}
function copyPersona(options) {
  if (options.confirmed !== true) throw new Error('请先确认复制个性化设置');
  const preview = inspectPersona(options);
  if (!preview.eligible) throw new Error('该账号无需修复或没有可用来源');
  if (!options.revision || preview.revision !== options.revision) throw new Error('目标个性化设置已变化，请重新查看并确认');
  if (!preview.sources.some(source => source.uid === options.sourceUid)) throw new Error('个性化设置来源无效');
  const target = personaDir(options.dataRoot, options.targetUid);
  const source = options.sourceUid === 'legacy' ? resolveTrustedRoot(options.dataRoot) : personaDir(options.dataRoot, options.sourceUid);
  const original = snapshot(target);
  const sourceFiles = snapshot(source);
  const state = { ...stateOf(original), version: stateOf(original).version || 1, onboardingCompletedAt: new Date().toISOString() };
  // Preserve target workspace metadata. Only the completed marker is repaired.
  const writes = {};
  for (const name of IDENTITY_FILES) if (nonempty(sourceFiles, name)) writes[name] = sourceFiles[name].text;
  writes['workspace-state.json'] = JSON.stringify(state, null, 2) + '\n';
  const backupDir = path.join(resolveTrustedRoot(options.backupRoot), 'persona', options.targetUid, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}`);
  assertSafePath(backupDir);
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  for (const name of Object.keys(original)) fs.writeFileSync(path.join(backupDir, name), original[name].text, { mode: 0o600, flag: 'wx' });
  // WorkBuddy is another process: it may finish onboarding while we back up.
  if (fingerprint(snapshot(target)) !== preview.revision) throw new Error('目标个性化设置已变化，请重新查看并确认');
  const existed = fs.existsSync(target);
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  const replace = options.replaceFile || replaceFileWithRetry;
  try {
    for (const name of Object.keys(writes)) replace(path.join(target, name), writes[name], 0o600);
    fs.rmSync(path.join(target, 'BOOTSTRAP.md'), { force: true });
  } catch (error) {
    try {
      for (const name of PERSONA_FILES) {
        if (original[name]) replaceFileWithRetry(path.join(target, name), original[name].text, original[name].mode);
        else fs.rmSync(path.join(target, name), { force: true });
      }
      if (!existed) fs.rmdirSync(target);
    } catch (_) { throw new Error('复制失败且回滚未完成，请从 WorkDaddy 的 persona 备份目录恢复'); }
    throw error;
  }
  return { status: 'copied', files: Object.keys(writes).length - 1, backupDir };
}
module.exports = {
  PERSONA_FILES, PERSONA_MODES, personaDir, inspectPersona, copyPersona,
  personaSettingsFile, readPersonaSettings, writePersonaSettings,
  sharedPersonaDir, listPersonaSources, configurePersona, dismissPersonaNotice, syncSharedPersonaForSwitch,
  memoryProfileFile, sharedMemoryProfileFile, parseMemoryProfile, renderMemoryProfile,
  restoreSharedMemoryProfile,
};
