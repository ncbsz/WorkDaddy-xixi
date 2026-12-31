'use strict';

const fs = require('fs');
const path = require('path');

// WorkBuddy 5.14.2 起在打包版主进程剥离全部调试启动开关
// （--remote-debugging-port / --inspect 等），除非 isOfficeDevToolsEnabled()。
// 该函数只在 NODE_ENV=development 时返回 true，因此 WorkDaddy 启动 5.14.2+
// 时注入 NODE_ENV=development 以恢复 CDP。开发模式会把登录信息文件改成
// <dataRoot>/auth/<authenticationId>-dev.info，需要同步镜像这份登录文件。
const DEV_AUTH_BY_PROFILE = Object.freeze({
  'workbuddy-cn': 'workbuddy-desktop-dev.info',
  'workbuddy-ai': 'workbuddy-desktop-ai-dev.info',
});
const NORMAL_AUTH_BY_PROFILE = Object.freeze({
  'workbuddy-cn': 'workbuddy-desktop.info',
  'workbuddy-ai': 'workbuddy-desktop-ai.info',
});
const DEBUG_GATE_MIN_VERSION = '5.14.2';

function compareVersions(left, right) {
  const parse = (value) => (/^\d+(?:\.\d+){0,3}$/.test(String(value || '')) ? String(value).split('.').map(Number) : null);
  const a = parse(left);
  const b = parse(right);
  if (!a || !b) return 0;
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const diff = (a[index] || 0) - (b[index] || 0);
    if (diff) return diff > 0 ? 1 : -1;
  }
  return 0;
}

function parseVersionFromBinary(binary) {
  const match = /[\\/]versions[\\/](\d+(?:\.\d+){1,3})[\\/]/i.exec(String(binary || ''));
  return match ? match[1] : '';
}

function needsDevDebugShim(profile, binary) {
  if (!profile || profile.kind !== 'workbuddy' || !profile.dataRoot) return false;
  if (!Object.hasOwn(DEV_AUTH_BY_PROFILE, profile.id)) return false;
  return compareVersions(parseVersionFromBinary(binary), DEBUG_GATE_MIN_VERSION) >= 0;
}

function devAuthFilePath(profile) {
  const name = profile && DEV_AUTH_BY_PROFILE[profile.id];
  if (!name || !profile.dataRoot) return '';
  return path.join(String(profile.dataRoot), 'auth', name);
}

function normalAuthFilePath(profile) {
  const name = profile && NORMAL_AUTH_BY_PROFILE[profile.id];
  if (!name || !profile.dataRoot) return '';
  return path.join(String(profile.dataRoot), 'auth', name);
}

function readAuthCandidate(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size < 64) return null;
    const raw = fs.readFileSync(file);
    const text = raw.toString('utf8', 'replace');
    // 登录信息可能是明文 JSON 或密文信封，两者都以 JSON 对象落盘；只校验结构，
    // 不解析也不记录任何令牌内容。
    if (!/^\s*\{/.test(text) || !/"(?:account|uid|auth)"\s*:/.test(text)) return null;
    return { file, raw, mtimeMs: stat.mtimeMs };
  } catch (_) {
    return null;
  }
}

function writeAuthAtomic(file, raw) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.wd-compat.tmp`;
  fs.writeFileSync(temp, raw, { mode: 0o600 });
  fs.renameSync(temp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch (_) { /* Windows 上 chmod 不改变 ACL，失败可忽略 */ }
}

/** 启动前保证开发模式读取的 *-dev.info 存在且是最新的登录信息。
 *  WorkBuddy 5.14.2 官方新路径（<dataRoot>/auth/workbuddy-desktop.info）与旧路径
 *  （CodeBuddyExtension 下）都可能更新；取其中最新的有效文件种子到 -dev 文件。 */
function prepareLaunchAuth(profile, binary, log = () => {}) {
  if (!needsDevDebugShim(profile, binary)) return { shim: false, seeded: false };
  const devFile = devAuthFilePath(profile);
  const candidates = [devFile, normalAuthFilePath(profile), profile.authFile]
    .filter(Boolean)
    .map(readAuthCandidate)
    .filter(Boolean);
  if (!candidates.length) return { shim: true, seeded: false, devFile };
  let newest = candidates[0];
  for (const candidate of candidates) {
    if (candidate.mtimeMs > newest.mtimeMs) newest = candidate;
  }
  const currentDev = candidates.find((candidate) => samePath(candidate.file, devFile));
  if (currentDev && (currentDev.mtimeMs >= newest.mtimeMs || sameBytes(currentDev.raw, newest.raw))) {
    return { shim: true, seeded: false, devFile };
  }
  try {
    writeAuthAtomic(devFile, newest.raw);
    log(`[compat] 已同步开发调试登录文件 ${path.basename(devFile)}（来源 ${path.basename(newest.file)}）`);
    return { shim: true, seeded: true, from: path.basename(newest.file), devFile };
  } catch (error) {
    log(`[compat] 写入 ${path.basename(devFile)} 失败: ${(error && error.message || error).toString().slice(0, 160)}`);
    return { shim: true, seeded: false, error: String(error && error.message || error).slice(0, 160), devFile };
  }
}

/** 开发调试模式运行期间 WorkBuddy 会刷新 -dev 登录文件；把最新内容回写给
 *  旧固定路径与官方新路径，使现有备份/切号/当前账号判定读取到最新令牌。 */
function syncDevAuthToLegacy(profile, log = () => {}) {
  if (!profile || !Object.hasOwn(DEV_AUTH_BY_PROFILE, profile.id) || !profile.dataRoot) {
    return { changed: false, skipped: true };
  }
  const dev = readAuthCandidate(devAuthFilePath(profile));
  if (!dev) return { changed: false };
  const targets = [normalAuthFilePath(profile), profile.authFile].filter(Boolean);
  let changed = false;
  for (const target of targets) {
    if (samePath(target, dev.file)) continue;
    try {
      const existing = fs.readFileSync(target);
      if (sameBytes(existing, dev.raw)) continue;
      const stat = fs.statSync(target);
      // 目标文件明显更新（例如刚被外部登录写入）时不回写，避免旧开发副本覆盖新登录。
      if (stat.mtimeMs > dev.mtimeMs + 1500) continue;
    } catch (error) {
      if (!error || error.code !== 'ENOENT') continue;
    }
    try {
      writeAuthAtomic(target, dev.raw);
      changed = true;
      log(`[compat] 已同步开发调试登录信息 -> ${path.basename(target)}`);
    } catch (error) {
      log(`[compat] 同步 ${path.basename(target)} 失败: ${(error && error.message || error).toString().slice(0, 160)}`);
    }
  }
  return { changed };
}

function samePath(left, right) {
  return path.resolve(String(left || '')) === path.resolve(String(right || ''));
}

function sameBytes(left, right) {
  return Buffer.isBuffer(left) && Buffer.isBuffer(right) && left.length === right.length && Buffer.compare(left, right) === 0;
}

module.exports = {
  DEBUG_GATE_MIN_VERSION,
  DEV_AUTH_BY_PROFILE,
  NORMAL_AUTH_BY_PROFILE,
  compareVersions,
  parseVersionFromBinary,
  needsDevDebugShim,
  devAuthFilePath,
  normalAuthFilePath,
  prepareLaunchAuth,
  syncDevAuthToLegacy,
};
