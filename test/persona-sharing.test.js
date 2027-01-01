'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const p = require('../scripts/persona');
function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wd-sharing-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const options = { dataRoot: path.join(root, 'client'), backupRoot: path.join(root, 'plugin'), currentUid: 'a', accounts: [{uid:'a'}, {uid:'b'}] };
  const file = (uid, name) => path.join(p.personaDir(options.dataRoot, uid), name);
  const write = (uid, name, text) => { fs.mkdirSync(path.dirname(file(uid,name)), {recursive:true}); fs.writeFileSync(file(uid,name),text); };
  for (const uid of ['a','b']) for (const name of ['IDENTITY.md','USER.md','SOUL.md']) write(uid,name,uid + name);
  write('b','workspace-state.json',JSON.stringify({custom:42}));
  const enable = () => p.configurePersona({...options,mode:'shared',sourceUid:'a',revision:p.listPersonaSources(options)[0].revision});
  return {options,file,write,enable};
}
test('scoped enterprise identities never project backup ids into official personal directories', t => {
  const f = fixture(t);
  const uid = require('../scripts/account-identity').accountIdentity({uid:'a',enterpriseId:'company'});
  f.options.accounts.push({uid,rawUid:'a'});
  f.enable();
  assert.equal(p.inspectPersona({...f.options,targetUid:uid}).eligible,false);
  assert.equal(p.listPersonaSources(f.options).some(source=>source.uid===uid),false);
  assert.equal(p.syncSharedPersonaForSwitch({...f.options,sourceUid:'a',targetUid:uid}).skipped,true);
  assert.throws(()=>p.configurePersona({...f.options,currentUid:uid,mode:'shared'}),/企业身份/);
  assert.equal(fs.existsSync(p.personaDir(f.options.dataRoot,uid)),false);
  assert.equal(fs.readFileSync(f.file('a','USER.md'),'utf8'),'aUSER.md');
});
test('dismissal persists without selecting a mode and can later enable sharing', t => {
  const f=fixture(t);
  p.dismissPersonaNotice(f.options.backupRoot);
  assert.deepEqual(p.readPersonaSettings(f.options.backupRoot),{mode:'unset',noticeDismissed:true,activeUid:null,primaryUid:null});
  f.enable();
  assert.equal(p.readPersonaSettings(f.options.backupRoot).mode,'shared');
});
test('a redirected backup root supports unset settings, sharing and rollback without following inner links', t => {
  const f = fixture(t);
  const actualRoot = f.options.backupRoot;
  fs.mkdirSync(actualRoot);
  const alias = actualRoot + '-alias';
  fs.symlinkSync(actualRoot, alias, process.platform === 'win32' ? 'junction' : 'dir');
  f.options.backupRoot = alias;
  assert.equal(p.readPersonaSettings(alias).mode, 'unset');
  assert.equal(p.syncSharedPersonaForSwitch({ ...f.options, sourceUid: 'a', targetUid: 'b' }).skipped, true);
  f.enable();
  f.write('a', 'USER.md', 'updated');
  const prepared = p.syncSharedPersonaForSwitch({ ...f.options, sourceUid: 'a', targetUid: 'b' });
  assert.equal(fs.readFileSync(f.file('b', 'USER.md'), 'utf8'), 'updated');
  prepared.rollback();
  assert.equal(fs.readFileSync(f.file('b', 'USER.md'), 'utf8'), 'bUSER.md');
  const outside = path.join(path.dirname(actualRoot), 'outside');
  fs.mkdirSync(outside);
  fs.rmSync(path.join(actualRoot, 'persona', 'shared'), { recursive: true });
  fs.symlinkSync(outside, path.join(actualRoot, 'persona', 'shared'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => p.syncSharedPersonaForSwitch({ ...f.options, sourceUid: 'a', targetUid: 'b' }), /符号链接/);
  assert.deepEqual(fs.readdirSync(outside), []);
});
test('a not-yet-created backup root beneath a redirected parent can initialize settings', t => {
  const f = fixture(t);
  const actualRoot = f.options.backupRoot;
  fs.mkdirSync(actualRoot);
  const alias = actualRoot + '-alias';
  fs.symlinkSync(actualRoot, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const nested = path.join(alias, 'new', 'profile');
  assert.equal(p.readPersonaSettings(nested).mode, 'unset');
  p.dismissPersonaNotice(nested);
  assert.equal(p.readPersonaSettings(path.join(actualRoot, 'new', 'profile')).noticeDismissed, true);
});
test('a redirected client root supports sharing, switching and rollback but rejects inner links', t => {
  const f = fixture(t);
  const actualRoot = f.options.dataRoot;
  const alias = actualRoot + '-alias';
  fs.symlinkSync(actualRoot, alias, process.platform === 'win32' ? 'junction' : 'dir');
  f.options.dataRoot = alias;
  f.enable();
  f.write('a', 'USER.md', 'updated through redirected root');
  const result = p.syncSharedPersonaForSwitch({ ...f.options, sourceUid: 'a', targetUid: 'b' });
  assert.equal(fs.readFileSync(f.file('b', 'USER.md'), 'utf8'), 'updated through redirected root');
  result.rollback();
  assert.equal(fs.readFileSync(f.file('b', 'USER.md'), 'utf8'), 'bUSER.md');
  const outside = path.join(path.dirname(actualRoot), 'outside-client');
  fs.mkdirSync(outside);
  fs.rmSync(path.join(actualRoot, 'user-b-personal'), { recursive: true });
  fs.symlinkSync(outside, path.join(actualRoot, 'user-b-personal'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => p.syncSharedPersonaForSwitch({ ...f.options, sourceUid: 'a', targetUid: 'b' }), /符号链接/);
  assert.deepEqual(fs.readdirSync(outside), []);
});
test('primary account edits reach other accounts; non-primary edits are not a source and are backed up before overwrite', t => {
  const f=fixture(t); f.enable();
  f.write('a','MEMORY.md','new A memory');
  p.syncSharedPersonaForSwitch({...f.options,targetUid:'b'});
  assert.equal(fs.readFileSync(f.file('b','MEMORY.md'),'utf8'),'new A memory');
  assert.equal(JSON.parse(fs.readFileSync(f.file('b','workspace-state.json'))).custom,42);
  // 非主账号 B 上的修改不会成为同步来源；切回主账号 A 时不改变 A 与共享基准。
  f.write('b','USER.md','edited B'); fs.unlinkSync(f.file('b','MEMORY.md'));
  p.syncSharedPersonaForSwitch({...f.options,targetUid:'a'});
  assert.equal(fs.readFileSync(f.file('a','USER.md'),'utf8'),'aUSER.md');
  assert.equal(fs.readFileSync(path.join(p.sharedPersonaDir(f.options.backupRoot),'USER.md'),'utf8'),'aUSER.md');
  assert.equal(p.readPersonaSettings(f.options.backupRoot).primaryUid,'a');
  // 再次切到 B 时用主账号 A 覆盖 B，并保留 B 被覆盖前的备份。
  p.syncSharedPersonaForSwitch({...f.options,targetUid:'b'});
  assert.equal(fs.readFileSync(f.file('b','USER.md'),'utf8'),'aUSER.md');
  assert.equal(fs.readFileSync(f.file('b','MEMORY.md'),'utf8'),'new A memory');
  const backupRoot=path.join(f.options.backupRoot,'persona','backups','b');
  const backups=fs.readdirSync(backupRoot);
  assert.ok(backups.some(name=>fs.readFileSync(path.join(backupRoot,name,'USER.md'),'utf8')==='edited B'));
});
test('primary edits are captured when switching to the primary account and reach every other account', t => {
  const f=fixture(t); f.enable();
  f.write('a','USER.md','primary edit');
  p.syncSharedPersonaForSwitch({...f.options,sourceUid:'b',targetUid:'a'});
  assert.equal(fs.readFileSync(path.join(p.sharedPersonaDir(f.options.backupRoot),'USER.md'),'utf8'),'primary edit');
  p.syncSharedPersonaForSwitch({...f.options,sourceUid:'a',targetUid:'b'});
  assert.equal(fs.readFileSync(f.file('b','USER.md'),'utf8'),'primary edit');
});
test('changing the primary account persists primaryUid and later syncs from the new primary', t => {
  const f=fixture(t); f.enable();
  const sourceB=p.listPersonaSources(f.options).find(source=>source.uid==='b');
  const changed=p.configurePersona({...f.options,currentUid:'a',mode:'shared',sourceUid:'b',revision:sourceB.revision});
  assert.equal(changed.settings.primaryUid,'b');
  assert.equal(changed.settings.activeUid,'a');
  assert.equal(p.readPersonaSettings(f.options.backupRoot).primaryUid,'b');
  assert.equal(fs.readFileSync(f.file('a','USER.md'),'utf8'),'bUSER.md');
  // B 成为主账号后，A 的修改不再作为来源，切到 A 会从 B 重新投影。
  f.write('a','USER.md','A stale edit');
  f.write('b','USER.md','B main edit');
  p.syncSharedPersonaForSwitch({...f.options,sourceUid:'a',targetUid:'a'});
  assert.equal(fs.readFileSync(f.file('a','USER.md'),'utf8'),'B main edit');
  assert.equal(p.readPersonaSettings(f.options.backupRoot).primaryUid,'b');
});
test('legacy shared settings make the current account the primary and old settings inherit activeUid', t => {
  const f=fixture(t);
  for(const name of ['IDENTITY.md','USER.md','SOUL.md']) fs.writeFileSync(path.join(f.options.dataRoot,name),'legacy '+name);
  const legacy=p.listPersonaSources(f.options).find(source=>source.uid==='legacy');
  const changed=p.configurePersona({...f.options,currentUid:'a',mode:'shared',sourceUid:'legacy',revision:legacy.revision});
  assert.equal(changed.settings.primaryUid,'a');
  assert.equal(fs.readFileSync(path.join(p.sharedPersonaDir(f.options.backupRoot),'USER.md'),'utf8'),'legacy USER.md');
  // 1.6.3 及以前只写了 activeUid，没有 primaryUid。
  const file=p.personaSettingsFile(f.options.backupRoot);
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,JSON.stringify({mode:'shared',noticeDismissed:true,activeUid:'b'}));
  const migrated=p.readPersonaSettings(f.options.backupRoot);
  assert.equal(migrated.primaryUid,'b');
  assert.equal(migrated.activeUid,'b');
});
test('independent mode leaves other account untouched; re-enabling asks for a fresh source', t => {
  const f=fixture(t); f.enable(); p.configurePersona({...f.options,mode:'independent'});
  f.write('a','USER.md','private');
  assert.equal(p.syncSharedPersonaForSwitch({...f.options,sourceUid:'a',targetUid:'b'}).skipped,true);
  assert.equal(fs.readFileSync(f.file('b','USER.md'),'utf8'),'bUSER.md');
  assert.throws(()=>p.configurePersona({...f.options,mode:'shared'}),/来源/);
});
test('stale selection, unknown account and symlinks fail before replacement; outside logins resume the tracked copy', t => {
  const f=fixture(t); const revision=p.listPersonaSources(f.options)[0].revision;
  f.write('a','USER.md','changed');
  assert.throws(()=>p.configurePersona({...f.options,mode:'shared',sourceUid:'a',revision}),/变化/);
  assert.throws(()=>p.configurePersona({...f.options,mode:'shared',sourceUid:'unknown'}),/来源/);
  f.enable();
  // 切回主账号自身：仍以主账号目录为来源，不因当前登录账号变化而阻塞，
  // 并使共享基准与主账号保持一致。
  const primarySwitch=p.syncSharedPersonaForSwitch({...f.options,sourceUid:'b',targetUid:'a'});
  assert.ok(primarySwitch && !primarySwitch.skipped);
  const before=fs.readFileSync(f.file('b','USER.md'),'utf8');
  fs.symlinkSync(f.file('a','USER.md'),f.file('b','MEMORY.md'));
  assert.throws(()=>p.syncSharedPersonaForSwitch({...f.options,sourceUid:'a',targetUid:'b'}),/符号链接/);
  assert.equal(fs.readFileSync(f.file('b','USER.md'),'utf8'),before);
});
test('enterprise hops and outside logins always sync from the fixed primary account', t => {
  const f=fixture(t);
  const enterpriseUid=require('../scripts/account-identity').accountIdentity({uid:'a',enterpriseId:'company'});
  f.options.accounts.push({uid:enterpriseUid,rawUid:'a',type:'enterprise',enterpriseId:'company'},{uid:'c'});
  f.enable();
  f.write('a','USER.md','shared edit');
  assert.equal(p.syncSharedPersonaForSwitch({...f.options,sourceUid:'a',targetUid:enterpriseUid}).skipped,true);
  assert.equal(p.readPersonaSettings(f.options.backupRoot).activeUid,'a');
  assert.equal(fs.existsSync(p.personaDir(f.options.dataRoot,enterpriseUid)),false);
  p.syncSharedPersonaForSwitch({...f.options,sourceUid:enterpriseUid,targetUid:'b'});
  assert.equal(fs.readFileSync(f.file('b','USER.md'),'utf8'),'shared edit');
  assert.equal(p.readPersonaSettings(f.options.backupRoot).activeUid,'b');
  // A personal account signed in outside WorkDaddy resumes the last projection.
  p.syncSharedPersonaForSwitch({...f.options,sourceUid:'a',targetUid:'c'});
  assert.equal(fs.readFileSync(f.file('c','USER.md'),'utf8'),'shared edit');
  assert.equal(p.readPersonaSettings(f.options.backupRoot).activeUid,'c');
});
test('an unusable shared copy skips persona sync without blocking the switch', t => {
  const f=fixture(t); f.enable();
  f.options.accounts.push({uid:'c'});
  fs.unlinkSync(f.file('a','USER.md'));
  fs.unlinkSync(path.join(p.sharedPersonaDir(f.options.backupRoot),'USER.md'));
  const result=p.syncSharedPersonaForSwitch({...f.options,sourceUid:'b',targetUid:'c'});
  assert.equal(result.skipped,true);
  assert.equal(result.reason,'source-changed');
  assert.equal(fs.existsSync(f.file('c','USER.md')),false);
  assert.equal(p.readPersonaSettings(f.options.backupRoot).activeUid,'a');
});
test('failed transaction restores canonical, target and settings; switch failure can undo prepared sharing', t => {
  const f=fixture(t); f.enable(); f.write('a','USER.md','new');
  const before=fs.readFileSync(f.file('b','USER.md'),'utf8'); let writes=0;
  const replace = require('../scripts/atomic-file-write').replaceFileWithRetry;
  assert.throws(()=>p.syncSharedPersonaForSwitch({...f.options,sourceUid:'a',targetUid:'b',replaceFile:(...args)=>{
    if(++writes===2) throw new Error('disk failed');
    return replace(...args);
  }}),/disk failed/);
  assert.equal(fs.readFileSync(f.file('b','USER.md'),'utf8'),before);
  assert.equal(fs.readFileSync(path.join(p.sharedPersonaDir(f.options.backupRoot),'USER.md'),'utf8'),'aUSER.md');
  assert.equal(p.readPersonaSettings(f.options.backupRoot).activeUid,'a');
  const prepared=p.syncSharedPersonaForSwitch({...f.options,sourceUid:'a',targetUid:'b'}); prepared.rollback();
  assert.equal(fs.readFileSync(f.file('b','USER.md'),'utf8'),before);
  assert.equal(p.readPersonaSettings(f.options.backupRoot).activeUid,'a');
});
test('edits arriving during backup abort sharing before canonical or destination changes', t => {
  const f=fixture(t); f.enable(); f.write('a','USER.md','before backup');
  const write=fs.writeFileSync;
  let changed=false;
  t.mock.method(fs,'writeFileSync',function(file,...args) {
    const result=write.call(fs,file,...args);
    if (!changed && String(file).includes(path.join('persona','backups'))) {
      changed=true;
      write.call(fs,f.file('a','USER.md'),'edited during backup');
    }
    return result;
  });
  assert.throws(()=>p.syncSharedPersonaForSwitch({...f.options,sourceUid:'a',targetUid:'b'}),/来源个性化设置已变化/);
  assert.equal(changed,true);
  assert.equal(fs.readFileSync(f.file('a','USER.md'),'utf8'),'edited during backup');
  assert.equal(fs.readFileSync(f.file('b','USER.md'),'utf8'),'bUSER.md');
  assert.equal(fs.readFileSync(path.join(p.sharedPersonaDir(f.options.backupRoot),'USER.md'),'utf8'),'aUSER.md');
  assert.equal(p.readPersonaSettings(f.options.backupRoot).activeUid,'a');
});
test('invalid settings never replace a previously saved preference', t => {
  const f=fixture(t); p.dismissPersonaNotice(f.options.backupRoot);
  assert.throws(()=>p.writePersonaSettings(f.options.backupRoot,{mode:'shared',noticeDismissed:true,activeUid:'../a'}),/设置无效/);
  assert.throws(()=>p.writePersonaSettings(f.options.backupRoot,{mode:'shared',noticeDismissed:true,activeUid:'a',primaryUid:'../b'}),/设置无效/);
  assert.deepEqual(p.readPersonaSettings(f.options.backupRoot),{mode:'unset',noticeDismissed:true,activeUid:null,primaryUid:null});
});
test('completed accounts with BOOTSTRAP left and non-empty MEMORY are usable sources', t => {
  const f=fixture(t);
  // 新版 WorkBuddy 的已完成账号：仍有 BOOTSTRAP.md，workspace-state 没有 onboardingCompletedAt，
  // 但 MEMORY.md 已有内容。
  f.write('a','BOOTSTRAP.md','template onboarding');
  f.write('a','MEMORY.md','persisted memory');
  assert.equal(p.listPersonaSources(f.options).find(source=>source.uid==='a').available,true);
  assert.equal(p.listPersonaSources(f.options).find(source=>source.uid==='b').available,true);
  f.enable();
  assert.equal(p.readPersonaSettings(f.options.backupRoot).primaryUid,'a');
  // 仅有模板文件、没有任何完成迹象的账号仍视为未设置。
  f.write('c','IDENTITY.md','template'); f.write('c','USER.md','template'); f.write('c','SOUL.md','template'); f.write('c','BOOTSTRAP.md','template');
  f.options.accounts.push({uid:'c'});
  assert.equal(p.listPersonaSources(f.options).find(source=>source.uid==='c').available,false);
});
test('source picker lists every account, explains unavailable accounts, and names the pre-upgrade settings', t => {
  const f=fixture(t);
  fs.rmSync(path.dirname(f.file('b','USER.md')),{recursive:true});
  for(const name of ['IDENTITY.md','USER.md','SOUL.md']) fs.writeFileSync(path.join(f.options.dataRoot,name),'before upgrade '+name);
  const sources=p.listPersonaSources(f.options);
  assert.deepEqual(sources.map(s=>s.uid),['a','b','legacy']);
  assert.equal(sources[0].available,true);
  assert.equal(sources[1].available,false);
  assert.equal(sources[1].unavailableReason,'未设置');
  assert.equal(sources[1].revision,undefined);
  assert.equal(sources[2].nickname,'升级前共用的设置');
  assert.equal(sources[2].available,true);
  assert.throws(()=>p.configurePersona({...f.options,mode:'shared',sourceUid:'b',revision:sources[0].revision}),/来源/);
  assert.equal(JSON.stringify(sources).includes('before upgrade'),false);
});

function writeMemoryProfile(f, uid, block, version = 0, updatedAt = '2026-10-31T11:58:38+08:00') {
  const file = p.memoryProfileFile(f.options.dataRoot, uid);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const raw = `# User Memory Profile\n> Last updated: ${updatedAt}\n> Version: ${version}\n\n## Memory Block\n\n${block}\n\n---\n\n<!-- RAW_JSON_START\n${JSON.stringify({ uid, memoryBlock: block, version, updatedAt }, null, 2)}\nRAW_JSON_END -->\n`;
  fs.writeFileSync(file, raw);
  return file;
}

test('shared persona sync copies the primary long-term memory profile to other accounts with uid rewritten', t => {
  const f = fixture(t);
  const aFile = writeMemoryProfile(f, 'a', '**工作背景**\nA long-term memory', 11, '2026-10-31T11:58:38+08:00');
  const aRaw = fs.readFileSync(aFile, 'utf8');
  const bFile = writeMemoryProfile(f, 'b', 'B old memory', 2, '2026-09-01T00:00:00Z');
  assert.equal(p.renderMemoryProfile(p.parseMemoryProfile(aRaw, 'a'), 'a'), aRaw, '主账号记忆档案应可原样往返');
  f.enable();
  // 选择主账号时只更新共享基准，不改写主账号自身的记忆档案。
  assert.equal(fs.readFileSync(aFile, 'utf8'), aRaw);
  assert.equal(fs.readFileSync(p.sharedMemoryProfileFile(f.options.backupRoot), 'utf8'), aRaw);
  p.syncSharedPersonaForSwitch({ ...f.options, sourceUid: 'a', targetUid: 'b' });
  const bParsed = p.parseMemoryProfile(fs.readFileSync(bFile, 'utf8'), 'b');
  assert.equal(bParsed.data.uid, 'b');
  assert.equal(bParsed.memoryBlock, '**工作背景**\nA long-term memory');
  assert.equal(bParsed.version, 11);
  assert.equal(bParsed.updatedAt, '2026-10-31T11:58:38+08:00');
  const backupRoot = path.join(f.options.backupRoot, 'persona', 'backups', 'b-memory');
  const backupTexts = fs.readdirSync(backupRoot).map(name => fs.readFileSync(path.join(backupRoot, name, 'b_memory.md'), 'utf8'));
  assert.ok(backupTexts.some(text => text.includes('B old memory')));
});

test('non-primary memory edits are ignored while primary memory edits propagate to targets', t => {
  const f = fixture(t);
  writeMemoryProfile(f, 'a', 'A v11', 11);
  writeMemoryProfile(f, 'b', 'B base', 1);
  f.enable();
  p.syncSharedPersonaForSwitch({ ...f.options, sourceUid: 'a', targetUid: 'b' });
  assert.equal(p.parseMemoryProfile(fs.readFileSync(p.memoryProfileFile(f.options.dataRoot, 'b'), 'utf8'), 'b').memoryBlock, 'A v11');
  // 非主账号 B 上的记忆修改（即使版本号更高）不作为来源；再次同步时被主账号覆盖并保留备份。
  writeMemoryProfile(f, 'b', 'B edited', 99, '2026-12-01T00:00:00Z');
  p.syncSharedPersonaForSwitch({ ...f.options, sourceUid: 'b', targetUid: 'a' });
  assert.equal(p.parseMemoryProfile(fs.readFileSync(p.memoryProfileFile(f.options.dataRoot, 'a'), 'utf8'), 'a').memoryBlock, 'A v11');
  assert.equal(p.parseMemoryProfile(fs.readFileSync(p.sharedMemoryProfileFile(f.options.backupRoot), 'utf8'), '').memoryBlock, 'A v11');
  p.syncSharedPersonaForSwitch({ ...f.options, sourceUid: 'b', targetUid: 'b' });
  assert.equal(p.parseMemoryProfile(fs.readFileSync(p.memoryProfileFile(f.options.dataRoot, 'b'), 'utf8'), 'b').memoryBlock, 'A v11');
  // 主账号更新长期记忆后，下一次切号/同步会携带新内容与版本号。
  writeMemoryProfile(f, 'a', 'A v12', 12, '2026-12-02T00:00:00+08:00');
  p.syncSharedPersonaForSwitch({ ...f.options, sourceUid: 'b', targetUid: 'a' });
  assert.equal(p.parseMemoryProfile(fs.readFileSync(p.sharedMemoryProfileFile(f.options.backupRoot), 'utf8'), '').memoryBlock, 'A v12');
  p.syncSharedPersonaForSwitch({ ...f.options, sourceUid: 'b', targetUid: 'b' });
  const bParsed = p.parseMemoryProfile(fs.readFileSync(p.memoryProfileFile(f.options.dataRoot, 'b'), 'utf8'), 'b');
  assert.equal(bParsed.memoryBlock, 'A v12');
  assert.equal(bParsed.version, 12);
});

test('changing the primary account copies its long-term memory to the current account and canonical snapshot', t => {
  const f = fixture(t);
  writeMemoryProfile(f, 'a', 'A mem', 11);
  writeMemoryProfile(f, 'b', 'B mem', 3);
  f.enable();
  const sourceB = p.listPersonaSources(f.options).find(source => source.uid === 'b');
  const changed = p.configurePersona({ ...f.options, currentUid: 'a', mode: 'shared', sourceUid: 'b', revision: sourceB.revision });
  assert.equal(changed.settings.primaryUid, 'b');
  const aParsed = p.parseMemoryProfile(fs.readFileSync(p.memoryProfileFile(f.options.dataRoot, 'a'), 'utf8'), 'a');
  assert.equal(aParsed.memoryBlock, 'B mem');
  assert.equal(aParsed.data.uid, 'a');
  assert.equal(p.parseMemoryProfile(fs.readFileSync(p.memoryProfileFile(f.options.dataRoot, 'b'), 'utf8'), 'b').memoryBlock, 'B mem');
  assert.equal(p.parseMemoryProfile(fs.readFileSync(p.sharedMemoryProfileFile(f.options.backupRoot), 'utf8'), '').memoryBlock, 'B mem');
});

test('cached primary memory profile is used when the primary memory file is unavailable', t => {
  const f = fixture(t);
  writeMemoryProfile(f, 'a', 'A cached', 11);
  f.options.accounts.push({ uid: 'c' });
  f.enable();
  p.syncSharedPersonaForSwitch({ ...f.options, targetUid: 'b' });
  fs.rmSync(p.memoryProfileFile(f.options.dataRoot, 'a'), { force: true });
  p.syncSharedPersonaForSwitch({ ...f.options, targetUid: 'c' });
  const cParsed = p.parseMemoryProfile(fs.readFileSync(p.memoryProfileFile(f.options.dataRoot, 'c'), 'utf8'), 'c');
  assert.equal(cParsed.memoryBlock, 'A cached');
  assert.equal(cParsed.data.uid, 'c');
});

test('memory write failure rolls back persona projection, settings and target memory', t => {
  const f = fixture(t);
  writeMemoryProfile(f, 'a', 'A mem', 11);
  const bMemory = writeMemoryProfile(f, 'b', 'B original', 1);
  f.enable();
  const beforeUser = fs.readFileSync(f.file('b', 'USER.md'), 'utf8');
  const beforeMemory = fs.readFileSync(bMemory, 'utf8');
  const replace = require('../scripts/atomic-file-write').replaceFileWithRetry;
  assert.throws(() => p.syncSharedPersonaForSwitch({ ...f.options, sourceUid: 'a', targetUid: 'b',
    replaceFile: (file, ...args) => {
      if (String(file) === bMemory) throw new Error('memory disk failed');
      return replace(file, ...args);
    },
  }), /memory disk failed/);
  assert.equal(fs.readFileSync(f.file('b', 'USER.md'), 'utf8'), beforeUser);
  assert.equal(fs.readFileSync(bMemory, 'utf8'), beforeMemory);
  assert.equal(p.readPersonaSettings(f.options.backupRoot).activeUid, 'a');
});

test('empty memory profile written back by WorkBuddy is restored from the primary without repeated backups', t => {
  const f = fixture(t);
  writeMemoryProfile(f, 'a', 'A main memory', 11);
  writeMemoryProfile(f, 'b', '', 0);
  f.enable();
  // WorkBuddy 会在共享启用后把目标账号档案周期性写回空 Version 0。
  writeMemoryProfile(f, 'b', '', 0);
  const backupDir = path.join(f.options.backupRoot, 'persona', 'backups', 'b-memory');
  const backupsBefore = fs.existsSync(backupDir) ? fs.readdirSync(backupDir).length : 0;
  const restored = p.restoreSharedMemoryProfile({ ...f.options, targetUid: 'b' });
  assert.equal(restored.restored, true);
  const parsed = p.parseMemoryProfile(fs.readFileSync(p.memoryProfileFile(f.options.dataRoot, 'b'), 'utf8'), 'b');
  assert.equal(parsed.memoryBlock, 'A main memory');
  assert.equal(parsed.data.uid, 'b');
  assert.equal(parsed.version, 11);
  const backupsAfter = fs.existsSync(backupDir) ? fs.readdirSync(backupDir).length : 0;
  assert.equal(backupsAfter, backupsBefore, '恢复被覆盖的空档案不应反复生成备份');
  // 已有有效内容的档案视为用户/客户端新内容，不强制覆盖。
  writeMemoryProfile(f, 'b', 'B custom edit', 2);
  assert.equal(p.restoreSharedMemoryProfile({ ...f.options, targetUid: 'b' }).skipped, true);
  assert.equal(p.parseMemoryProfile(fs.readFileSync(p.memoryProfileFile(f.options.dataRoot, 'b'), 'utf8'), 'b').memoryBlock, 'B custom edit');
  // 主账号自身不改写。
  writeMemoryProfile(f, 'a', 'A main memory updated', 12);
  assert.equal(p.restoreSharedMemoryProfile({ ...f.options, targetUid: 'a' }).skipped, true);
  assert.equal(p.parseMemoryProfile(fs.readFileSync(p.memoryProfileFile(f.options.dataRoot, 'a'), 'utf8'), 'a').memoryBlock, 'A main memory updated');
  // 主账号被 WorkBuddy 写回空档案时：不得把空记忆传播给目标账号，而是回退共享基准。
  writeMemoryProfile(f, 'a', '', 0);
  writeMemoryProfile(f, 'b', 'B keep', 2);
  p.syncSharedPersonaForSwitch({ ...f.options, targetUid: 'b' });
  assert.equal(p.parseMemoryProfile(fs.readFileSync(p.memoryProfileFile(f.options.dataRoot, 'b'), 'utf8'), 'b').memoryBlock, 'A main memory');
  assert.equal(p.parseMemoryProfile(fs.readFileSync(p.sharedMemoryProfileFile(f.options.backupRoot), 'utf8'), '').memoryBlock, 'A main memory');
  // 主账号自身的空档案也会从共享基准恢复。
  assert.equal(p.restoreSharedMemoryProfile({ ...f.options, targetUid: 'a' }).restored, true);
  assert.equal(p.parseMemoryProfile(fs.readFileSync(p.memoryProfileFile(f.options.dataRoot, 'a'), 'utf8'), 'a').memoryBlock, 'A main memory');
  // 独立模式不恢复空档案。
  p.configurePersona({ ...f.options, currentUid: 'a', mode: 'independent' });
  writeMemoryProfile(f, 'b', '', 0);
  assert.equal(p.restoreSharedMemoryProfile({ ...f.options, targetUid: 'b' }).skipped, true);
});

test('daemon watches the active memory directory and restores overwritten profiles', () => {
  const daemon = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'daemon.js'), 'utf8');
  assert.match(daemon, /function setupPersonaMemoryWatch\(\)/);
  assert.match(daemon, /restoreSharedMemoryProfile\(\{ dataRoot: PROFILE\.dataRoot, backupRoot: DATA_DIR/);
  assert.match(daemon, /personaMemoryWatcher = fs\.watch\(dir/);
  assert.match(daemon, /schedulePersonaMemoryProtect\(name\.slice\(0, -'_memory\.md'\.length\)\)/);
});
