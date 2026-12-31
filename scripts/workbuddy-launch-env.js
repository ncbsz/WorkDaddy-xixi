'use strict';

const fs = require('fs');
const path = require('path');
const { needsDevDebugShim, prepareLaunchAuth } = require('./workbuddy-debug-compat.js');

// Update origins differ from the billing/API host (CN uses codebuddy.cn there).
const UPDATE_ORIGINS = Object.freeze({
  'workbuddy-cn': 'https://www.workbuddy.cn',
  'workbuddy-ai': 'https://www.workbuddy.ai',
});

function getWorkBuddyLaunchEnv(profile, dataDir, platform = process.platform, env = process.env, options = {}) {
  const childEnv = { ...env };
  if (platform !== 'win32' || profile.customTarget || !Object.hasOwn(UPDATE_ORIGINS, profile.id)) return childEnv;
  if (!profile.dataRoot || !path.isAbsolute(profile.dataRoot) || !dataDir || !path.isAbsolute(dataDir)) {
    throw new Error('无法隔离 WorkBuddy 更新：客户端或 WorkDaddy 数据目录不是绝对路径');
  }

  // #424: the official Windows updater restores cached Setup.exe files before
  // checking its feed. Pinning the URL alone cannot exclude a sibling installer.
  // A stable profile-specific TEMP isolates the cache without deleting any files.
  // Use DATA_DIR rather than inherited TEMP so child restarts cannot nest paths.
  const tempDir = path.join(dataDir, 'client-tmp', profile.id);
  try {
    fs.mkdirSync(tempDir, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new Error('无法创建 WorkBuddy 独立临时目录，请检查 WorkDaddy 数据目录的写入权限', { cause: error });
  }
  const overrides = {
    WORKBUDDY_UPDATE_URL: UPDATE_ORIGINS[profile.id],
    WORKBUDDY_CONFIG_DIR: profile.dataRoot,
    CODEBUDDY_CONFIG_DIR: profile.dataRoot,
    WORKBUDDY_DATA_FOLDER_NAME: path.basename(profile.dataRoot),
    TEMP: tempDir,
    TMP: tempDir,
  };
  // WorkBuddy 5.14.2+ 在打包版剥离全部调试启动开关，只有 NODE_ENV=development
  // 会让 isOfficeDevToolsEnabled() 放行 CDP。只对命中该版本门控的官方主程序注入，
  // 并以开发登录文件 *-dev.info 与旧路径互为镜像（见 workbuddy-debug-compat.js）。
  if (needsDevDebugShim(profile, options.binary)) {
    prepareLaunchAuth(profile, options.binary, typeof options.log === 'function' ? options.log : () => {});
    overrides.NODE_ENV = 'development';
  }
  // Windows keys are case-insensitive. Remove aliases before adding canonical
  // names; Node otherwise passes only the first case variant to the child.
  for (const key of Object.keys(childEnv)) {
    if (Object.hasOwn(overrides, key.toUpperCase())) delete childEnv[key];
  }
  return Object.assign(childEnv, overrides);
}

module.exports = { getWorkBuddyLaunchEnv };
