const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const assert = require('node:assert/strict');
const {once} = require('node:events');
const {chromium} = require('playwright');
const repo = path.resolve(__dirname, '..');
const out = process.env.QQFARM_UI_DETAILS_OUTPUT || path.join(repo, 'test-results', 'ui-details');
fs.mkdirSync(out, {recursive: true});
const now=Date.now(),primary={label:'主面板',baseUrl:'http://primary.example.test',mode:'token',hasToken:true,hasAuth:true},backup={label:'备用面板',baseUrl:'http://backup.example.test',mode:'code',hasCode:true,hasAuth:true};
const state={version:'3.8.5',ipc_ready:true,instance_id:'mock-ui',data_path:'/data',now,config:{enabled:true,pushOnLogin:true,refreshMinutes:0,staleHours:12,autoRepair:true,repairMinutes:30,panels:[primary,backup],activePanel:0},accounts:Array.from({length:8},(_,i)=>({self_id:10001+i,protocol_id:i===0?0:i,nickname:['春日农场','晚风牧场','小麦计划'][i]||`农场账号${i+1}`,remark:'',online:i<6,platform:'android',level:20+i,friend_count:30,group_count:3,code_age_ms:i===2?null:3600000})),panels:[{...primary,ok:true,ms:36,checkedAt:now,accounts:[{uin:'10001',running:true,hasCode:true}]},{...backup,ok:false,authBlocked:true,error:'凭据失效',accounts:[],checkedAt:now}],routing:{groups:{日常:[primary.baseUrl]},accounts:{'10001:0':{group:'日常',paused:false,targets:[]}}},sources:{accountsAt:now,accountsStale:false},stats:{todayOk:222,todayFail:7,todaySkipped:9,todayAttempts:238,definition:'按执行次数累计'},tasks:[{id:'failed-1',self_id:10001,protocol_id:0,panel:'备用面板',panel_url:backup.baseUrl,source:'manual',status:'failed',stage:'请检查凭据',attempt:1,max_attempts:4,updated_at:now,error:'认证失败'},{id:'waiting-1',self_id:10003,protocol_id:2,panel:'主面板',source:'manual',status:'retry_wait',stage:'等待重试',attempt:1,max_attempts:4,updated_at:now,next_at:now+30000}],history:[],schedule:{},retries:[]};

Object.assign(state.config, {panelStrategy: 'broadcast', maxConcurrent: 2, circuitFails: 5, circuitCooldownMinutes: 5});
let historyRows = Array.from({length: 121}, (_, i) => ({time: now - i * 1000, outcome: 'success', message: `历史记录 ${i + 1}`}));
let configFails = false, historyFails = false, historyNonJSON = false, holdProbe = false, historyClearFails = false;
let backupRows=[{name:'backup-a.json',bytes:2048},{name:'backup-b.json',bytes:1024}],configImportFails=false;
const heldProbes = [], heldHistory = [], calls = [], errors = [], checks = [];
let server, browser, page;
const count = path => calls.filter(c => c.path === path).length;
async function settleFrames(p) { await p.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))); }

(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => raw += c);
    req.on('end', () => {
      const url = new URL(req.url, 'http://mock'), body = raw ? JSON.parse(raw) : {};
      calls.push({path: url.pathname, query: url.search, body});
      const send = (status, value) => {
        if (res.destroyed) return;
        res.writeHead(status, {'Content-Type': 'application/json'});
        res.end(JSON.stringify(value));
      };
      if (url.pathname === '/api/state') return send(200, state);
      if (url.pathname === '/api/config') return setTimeout(() => {
        if (configFails) return send(500, {error: '模拟设置保存失败'});
        Object.assign(state.config, body.farm);
        send(200, {ok: true, state});
      }, 250);
      if (url.pathname === '/api/config/backups') return send(200, {backups: backupRows});
      if (url.pathname === '/api/config/backups/preview') return send(200, {name:url.searchParams.get('name'),fingerprint:'backup-fingerprint',currentFingerprint:'current-fingerprint',changes:[{field:'刷新间隔',before:'45',after:'60'}]});
      if (url.pathname === '/api/config/export') return server.emit('config-export', () => {
        send(200, {version: 'test', farm: {enabled: state.config.enabled, panels: state.config.panels.map(p => ({label: p.label, baseUrl: p.baseUrl, hasToken: !!p.hasToken}))}});
      });
      if (url.pathname === '/api/config/import') return server.emit('config-import', () => {
        if(configImportFails)return send(500,{error:'模拟配置导入失败'});
        Object.assign(state.config,body.farm);
        state.config.panels=body.farm.panels.map(p=>({...p,hasToken:!!p.token||!!p.hasToken,hasCode:!!p.accessCode||!!p.hasCode,hasPassword:!!p.password||!!p.hasPassword}));
        send(200,{ok:true,state});
      });
      if (url.pathname === '/api/config/rollback') return setTimeout(()=>{
        state.config.refreshMinutes=60;state.config.enabled=true;
        send(200,{ok:true,state});
      },250);
      if (url.pathname === '/api/setup/probe') {
        const complete = () => send(200, {ok: true, result: {ms: 24, accounts: 7, running: 5}});
        return holdProbe ? heldProbes.push(complete) : complete();
      }
      if (url.pathname === '/api/history_clear') return setTimeout(() => {
        if (historyClearFails) return send(500, {error: '模拟历史清空失败'});
        historyRows = [];
        send(200, {ok: true});
      }, 200);
      if (url.pathname === '/api/history/export') return setTimeout(() => send(200, {items: historyRows, total: historyRows.length}), 150);
      if (url.pathname === '/api/history') {
        if (historyNonJSON) {res.writeHead(502, {'Content-Type': 'text/html'});return res.end('<html>proxy error</html>');}
        if (historyFails) return send(503, {error: '模拟历史查询失败'});
        const offset = Math.min(Number(url.searchParams.get('offset')) || 0, historyRows.length);
        const items = structuredClone(historyRows.slice(offset, offset + 50));
        if (url.searchParams.get('account') === 'slow') return heldHistory.push(() => send(200, {items: [{time: now, message: '旧请求结果'}], offset: 0, total: 1}));
        return setTimeout(() => send(200, {items, offset, total: historyRows.length, limit: 50}), 120);
      }
      if (url.pathname === '/api/tasks') return send(200, {tasks: state.tasks});
      if (url.pathname.startsWith('/api/')) return send(200, {ok: true});
      const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      if (!['index.html', 'enhancements.js', 'enhancements.css'].includes(file)) {res.writeHead(404);return res.end();}
      res.writeHead(200, {'Content-Type': file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html;charset=utf-8'});
      res.end(fs.readFileSync(path.join(repo, 'web', file)));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  browser = await chromium.launch({channel: process.env.QQFARM_BROWSER_CHANNEL || 'msedge', headless: true});
  const context = await browser.newContext({viewport: {width: 1440, height: 1000}, reducedMotion: 'reduce'});
  await context.addInitScript(() => localStorage.setItem('mengka-admin-tab', 'obsolete-tab'));
  page = await context.newPage();
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', async d => {errors.push(`Unexpected browser dialog: ${d.type()}`);await d.dismiss();});
  const url = `http://127.0.0.1:${server.address().port}/`;
  await page.goto(url);
  await page.waitForSelector('#accounts .btnPush');
  assert.equal(await page.locator('#tab-accounts').getAttribute('aria-selected'), 'true');
  await page.evaluate(() => showTab('__proto__'));
  assert.equal(await page.locator('.tab-panel.active').count(), 1);
  assert.equal(await page.locator('#tab-accounts').getAttribute('tabindex'), '0');
  await page.locator('#tab-accounts').focus();await page.keyboard.press('End');
  assert.equal(await page.locator('#tab-settings').getAttribute('aria-selected'), 'true');
  checks.push('invalid saved tab fallback and keyboard navigation');

  await page.locator('#f_panelStrategy').selectOption('primary_backup');
  await page.locator('#f_maxConcurrent').fill('4');
  await page.locator('#f_circuitFails').fill('7');
  await page.locator('#f_circuitCooldownMinutes').fill('12');
  await page.locator('#f_refreshMinutes').fill('7');
  await page.locator('#btnSave').click();
  await page.waitForFunction(() => settingsSaving);
  assert.equal(await page.locator('#btnSave').getAttribute('aria-busy'), 'true');
  await page.evaluate(() => document.querySelector('#btnSave').click());
  await page.locator('#f_maxConcurrent').fill('6');
  await page.waitForFunction(() => !settingsSaving);
  assert.equal(count('/api/config'), 1, 'busy save must not be repeated');
  const saved = calls.find(c => c.path === '/api/config').body.farm;
  assert.equal(saved.panelStrategy, 'primary_backup');assert.equal(saved.maxConcurrent, 4);
  assert.equal(saved.circuitFails, 7);assert.equal(saved.circuitCooldownMinutes, 12);
  assert.equal(saved.refreshMinutes, 7, 'existing integer refresh intervals must remain valid');
  assert.equal(await page.locator('#f_maxConcurrent').inputValue(), '6');
  assert.equal(await page.evaluate(() => settingsDirty), true, 'edits made during save must remain dirty');
  await page.locator('#btnSave').click();await page.waitForFunction(() => !settingsSaving);
  assert.equal(state.config.maxConcurrent, 6);assert.equal(await page.evaluate(() => settingsDirty), false);
  checks.push('all operations settings persist and in-flight edits survive');

  const beforeInvalid = count('/api/config');
  await page.locator('#f_maxConcurrent').fill('0');await page.locator('#btnSave').click();
  assert.equal(count('/api/config'), beforeInvalid, 'out-of-range settings must not be submitted');
  assert.equal(await page.locator('#f_maxConcurrent').evaluate(el => el.validity.rangeUnderflow), true);
  await page.locator('#f_maxConcurrent').fill('6');
  configFails = true;await page.locator('#f_circuitFails').fill('9');await page.locator('#btnSave').click();
  await page.waitForFunction(() => !settingsSaving);
  assert.equal(await page.evaluate(() => settingsDirty), true);assert.equal(await page.locator('#f_circuitFails').inputValue(), '9');
  assert.equal(await page.locator('#btnSave').getAttribute('aria-busy'), null);
  configFails = false;await page.locator('#btnSave').click();await page.waitForFunction(() => !settingsSaving);
  checks.push('invalid settings blocked and failed saves preserve drafts');
  await page.screenshot({path: path.join(out, 'desktop-settings.png'), fullPage: true});

  await page.locator('#tab-panels').click();await page.locator('#setupStart').click();
  await page.locator('#wizardNext').click();assert((await page.locator('#wizardError').textContent()).includes('HTTP/HTTPS'));
  await page.locator('#wLabel').fill('测试面板');await page.locator('#wURL').fill('http://third.example.test');
  await page.locator('#wizardNext').click();assert.equal(await page.evaluate(() => document.activeElement.id), 'wSecret');
  await page.locator('#wSecret').fill('dummy-test-token');await page.locator('#wizardNext').click();
  assert.equal(await page.locator('#wizardNext').isDisabled(), true);
  holdProbe = true;await page.locator('#wizardProbe').click();await page.waitForFunction(() => !!wizardProbeController);
  await page.locator('#wizardBack').click();await page.locator('#wSecret').fill('changed-test-token');
  await page.locator('#wizardNext').click();
  heldProbes.shift()();await settleFrames(page);
  assert.equal(await page.evaluate(() => wizardChecked), null, 'old probe must not validate changed credentials');
  assert.equal(await page.locator('#wizardNext').isDisabled(), true);
  assert.equal(await page.locator('#wizardProbeResult').textContent(), '');
  checks.push('configuration edits invalidate in-flight wizard detection');

  await page.locator('#wizardProbe').click();await page.waitForFunction(() => !!wizardProbeController);
  await page.locator('#wizardClose').click();
  await page.locator('#setupWizard').waitFor({state: 'hidden'});
  assert.equal(await page.locator('#wSecret').inputValue(), '');
  await page.locator('#setupStart').click();heldProbes.shift()();await settleFrames(page);
  assert.equal(await page.evaluate(() => wizardChecked), null);assert.equal(await page.locator('#wSecret').inputValue(), '');
  checks.push('closing wizard cancels detection and clears credentials');

  holdProbe = false;
  await page.locator('#wLabel').fill('新测试面板');await page.locator('#wURL').fill('http://third.example.test');
  await page.locator('#wizardNext').click();await page.locator('#wSecret').fill('latest-test-token');await page.locator('#wizardNext').click();
  await page.locator('#wizardProbe').click();await page.waitForFunction(() => !!wizardChecked && !wizardProbeController);
  assert.equal(await page.locator('.wizard-steps [aria-current="step"]').textContent(), '检测');
  await page.locator('#wizardNext').click();
  const beforeWizardSave = count('/api/config');await page.locator('#wizardNext').click();await page.waitForFunction(() => wizardSaving);
  assert.equal(await page.locator('#wizardClose').isDisabled(), true);assert.equal(await page.locator('#wizardBack').isDisabled(), true);
  await page.keyboard.press('Escape');assert.equal(await page.locator('#setupWizard').isVisible(), true);
  await page.evaluate(() => document.querySelector('#wizardForm').dispatchEvent(new Event('submit', {bubbles: true, cancelable: true})));
  await page.locator('#setupWizard').waitFor({state: 'hidden'});
  assert.equal(count('/api/config'), beforeWizardSave + 1);assert.equal(state.config.panels.length, 3);
  checks.push('wizard save is single-submit with keyboard-safe progress');

  await page.locator('#tab-settings').click();
  await page.waitForFunction(()=>document.querySelector('#cfgBackupSelect option[value="backup-a.json"]'));
  await page.locator('#cfgBackupSelect').selectOption('backup-a.json');
  backupRows=[...backupRows].reverse();await page.evaluate(()=>refreshConfigBackups(true));
  assert.equal(await page.locator('#cfgBackupSelect').inputValue(),'backup-a.json','backup refresh must retain selected item');
  await page.locator('#f_repairMinutes').fill('41');
  const beforeRollback=count('/api/config/rollback');await page.locator('#btnCfgRollback').click();
  await page.locator('#actionConfirm').waitFor({state:'visible'});
  assert((await page.locator('#actionConfirmMessage').textContent()).includes('未保存的设置'));
  await page.locator('#actionConfirmCancel').click();await page.waitForFunction(()=>!configRestoring);
  assert.equal(count('/api/config/rollback'),beforeRollback);assert.equal(await page.evaluate(()=>settingsDirty),true);
  await page.locator('#btnCfgRollback').click();await page.locator('#actionConfirmAccept').click();
  await page.waitForFunction(()=>!configRestoring);
  assert.equal(count('/api/config/rollback'),beforeRollback+1);assert.equal(await page.locator('#f_refreshMinutes').inputValue(),'60');
  assert.equal(await page.evaluate(()=>settingsDirty),false,'rollback must replace dirty settings draft with restored state');
  checks.push('backup selection persists and rollback warns about/replaces unsaved drafts');

  await page.locator('#f_repairMinutes').fill('42');
  const importData={farm:{enabled:false,refreshMinutes:7,staleHours:18,autoRepair:true,repairMinutes:45,panelStrategy:'primary_backup',maxConcurrent:3,circuitFails:6,circuitCooldownMinutes:8,activePanel:0,panels:[{label:'导入面板',baseUrl:'http://imported.example.test',mode:'token'}]}};
  const importFile={name:'qqfarm-bot-config.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(importData))};
  const beforeImport=count('/api/config/import');await page.locator('#cfgFile').setInputFiles(importFile);
  await page.locator('#actionConfirm').waitFor({state:'visible'});
  assert((await page.locator('#actionConfirmMessage').textContent()).includes('未保存的设置'));
  await page.locator('#actionConfirmCancel').click();await page.waitForFunction(()=>!configRestoring);
  assert.equal(count('/api/config/import'),beforeImport);assert.equal(await page.locator('#f_repairMinutes').inputValue(),'42');
  await page.locator('#cfgFile').setInputFiles(importFile);
  const [[finishImport]] = await Promise.all([
    once(server, 'config-import', {signal: AbortSignal.timeout(10000)}),
    page.locator('#actionConfirmAccept').click(),
  ]);
  assert.equal(await page.locator('#f_enabled').isDisabled(), true, 'settings must be locked during config replacement');
  await page.evaluate(() => document.querySelector('#btnCfgImport').onclick());
  finishImport();
  await page.waitForFunction(() => !configRestoring);
  assert.equal(count('/api/config/import'), beforeImport + 1, 'config import must not be repeated while pending');
  assert.equal(state.config.enabled,false);assert.equal(await page.locator('#f_enabled').isChecked(),false);
  assert.equal(await page.locator('#f_refreshMinutes').inputValue(),'7');assert.equal(await page.locator('#f_repairMinutes').inputValue(),'45');
  assert.equal(await page.evaluate(()=>settingsDirty),false,'import must clear replaced draft');
  checks.push('config import cancellation, progress lock and draft replacement');

  const beforeBadImport=count('/api/config/import');
  await page.locator('#cfgFile').setInputFiles({name:'diagnostics.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify({version:'test',accounts:[]}))});
  await page.waitForFunction(()=>document.querySelector('#toastMsg').textContent.includes('诊断包不能作为配置导入'));
  assert.equal(count('/api/config/import'),beforeBadImport);
  await page.locator('#cfgFile').setInputFiles({name:'broken.json',mimeType:'application/json',buffer:Buffer.from('{invalid')});
  await page.waitForFunction(()=>document.querySelector('#toastMsg').textContent.includes('不是有效的 JSON'));
  await page.locator('#cfgFile').setInputFiles({name:'too-large.json',mimeType:'application/json',buffer:Buffer.alloc(255*1024+1,32)});
  await page.waitForFunction(()=>document.querySelector('#toastMsg').textContent.includes('不能超过 255 KB'));
  assert.equal(count('/api/config/import'),beforeBadImport);
  checks.push('import rejects diagnostics, malformed JSON and oversized files before submission');

  await page.locator('#f_maxConcurrent').fill('4');
  const beforeConfigExport = count('/api/config/export');
  const [[finishExport]] = await Promise.all([
    once(server, 'config-export', {signal: AbortSignal.timeout(10000)}),
    page.locator('#btnCfgExport').click(),
  ]);
  assert.equal(await page.locator('#btnCfgExport').getAttribute('aria-busy'), 'true');
  await page.evaluate(() => { void document.querySelector('#btnCfgExport').onclick(); });
  const downloadPromise = page.waitForEvent('download');
  finishExport();
  const configDownload = await downloadPromise;
  assert.equal(configDownload.suggestedFilename(), 'qqfarm-bot-config.json');
  await page.waitForFunction(() => !configExporting);
  assert.equal(count('/api/config/export'), beforeConfigExport + 1, 'config export must not be repeated while pending');
  assert((await page.locator('#toastMsg').textContent()).includes('未保存的修改未包含'));
  checks.push('config export prevents duplicate downloads and clarifies saved snapshot');

  await page.locator('#tab-activity').click();await page.waitForFunction(() => !historyLoading && historyTotal === 121);
  assert.equal(await page.locator('#historyRetry').isVisible(), false);
  assert.equal(await page.locator('#histPrev').isDisabled(), true);assert.equal(await page.locator('#histNext').isEnabled(), true);
  await page.locator('#histFrom').fill('2026-12-10');await page.locator('#histTo').fill('2026-12-01');
  const beforeDates = count('/api/history');await page.locator('#historyQuery [type="submit"]').click();
  assert.equal(count('/api/history'), beforeDates);assert((await page.locator('#histTo').evaluate(el => el.validationMessage)).includes('结束日期'));
  await page.locator('#histTo').fill('2026-12-20');await page.locator('#historyQuery [type="submit"]').click();
  await page.waitForFunction(() => historyLoading);
  assert.equal(await page.locator('#historyResults').getAttribute('aria-busy'), 'true');
  assert.equal(await page.locator('#histNext').isDisabled(), true);
  await page.waitForFunction(() => !historyLoading);
  checks.push('history date validation and visible query progress');

  const previousResults = await page.locator('#historyResults').innerHTML();
  historyFails = true;await page.locator('#historyQuery [type="submit"]').click();await page.waitForFunction(() => !historyLoading);
  assert.equal(await page.locator('#historyResults').innerHTML(), previousResults);assert.equal(await page.locator('#historyRetry').isVisible(), true);
  assert((await page.locator('#historyStatus').textContent()).includes('保留上次'));
  await page.screenshot({path: path.join(out, 'desktop-history-retry.png'), fullPage: true});
  historyFails = false;await page.locator('#historyRetry').click();await page.waitForFunction(() => !historyLoading);
  assert.equal(await page.locator('#historyRetry').isVisible(), false);
  historyNonJSON = true;await page.locator('#historyQuery [type="submit"]').click();await page.waitForFunction(() => !historyLoading);
  assert((await page.locator('#historyStatus').textContent()).includes('HTTP 502'));
  assert(!(await page.locator('#historyStatus').textContent()).includes('Unexpected token'));
  historyNonJSON = false;await page.locator('#historyRetry').click();await page.waitForFunction(() => !historyLoading);
  checks.push('failed history reads preserve results with retry and readable gateway errors');

  await page.locator('#histAccount').fill('slow');await page.locator('#historyQuery [type="submit"]').click();
  await page.waitForFunction(() => historyLoading);
  await page.locator('#histAccount').fill('fast');await page.evaluate(() => {void refreshHistory()});
  await page.waitForFunction(() => !historyLoading);heldHistory.shift()();await settleFrames(page);
  assert(!(await page.locator('#historyResults').textContent()).includes('旧请求结果'));
  await page.locator('#histAccount').fill('');
  await page.evaluate(() => {historyOffset=100;return refreshHistory()});
  assert.equal(await page.locator('#histPage').textContent(), '101–121 / 121');
  historyRows = historyRows.slice(0, 40);
  await page.evaluate(() => refreshHistory());await page.waitForFunction(() => !historyLoading);
  assert.equal(await page.evaluate(() => historyOffset), 0);assert.equal(await page.locator('#histPage').textContent(), '1–40 / 40');
  assert.equal(await page.locator('#histPrev').isDisabled(), true);assert.equal(await page.locator('#histNext').isDisabled(), true);
  checks.push('superseded history reads ignored and shrinking result pages corrected');

  const beforeExport = count('/api/history/export');await page.locator('#exportHistory').click();
  await page.waitForFunction(() => historyExporting);assert.equal(await page.locator('#exportHistory').getAttribute('aria-busy'), 'true');
  await page.evaluate(() => document.querySelector('#exportHistory').click());await page.waitForFunction(() => !historyExporting);
  assert.equal(count('/api/history/export'), beforeExport + 1);
  historyClearFails = true;await page.locator('#clearHistory').click();await page.locator('#actionConfirmAccept').click();
  await page.waitForFunction(() => historyClearing);await page.waitForFunction(() => !historyClearing);assert.equal(historyRows.length, 40);assert.equal(await page.locator('#historyResults .history-item').count(), 40);
  historyClearFails = false;
  const beforeClear = count('/api/history_clear');await page.locator('#clearHistory').click();await page.locator('#actionConfirmAccept').click();
  await page.waitForFunction(() => historyClearing);await page.evaluate(() => document.querySelector('#clearHistory').click());
  await page.waitForFunction(() => !historyClearing && !historyLoading);
  assert.equal(count('/api/history_clear'), beforeClear + 1);assert.equal(await page.locator('#histPage').textContent(), '0–0 / 0');
  assert.equal(await page.locator('#stTodaySuccess').textContent(), '222');assert.equal(state.tasks.length, 2);
  checks.push('history export and clear resist duplicate submissions and retain other data');

  await page.locator('#tab-panels').click();
  const more=page.locator('[data-panel-more="http://primary.example.test"]');
  await more.locator('summary').click();
  const moreLayout=await more.locator('.panel-more-actions').evaluate(el=>({width:el.getBoundingClientRect().width,available:el.closest('.panel-actions').getBoundingClientRect().width}));
  assert(moreLayout.width>=moreLayout.available-2,'expanded panel actions should use the full card width');
  await more.locator('[data-act="pause"]').focus();
  await page.evaluate(()=>load());
  assert(await more.locator('[data-act="del"]').isVisible());
  assert.equal(await page.evaluate(()=>document.activeElement.dataset.act),'pause');
  await page.keyboard.press('Escape');
  assert.equal(await more.locator('[data-act="del"]').isVisible(),false);
  assert(await more.locator('summary').evaluate(el=>el===document.activeElement));
  checks.push('panel disclosure preserves focus across refresh and closes with Escape');
  await page.locator('#tab-activity').click();
  await page.evaluate(()=>{window.auditTasks=STATE.tasks;STATE.tasks=STATE.tasks.map(t=>({...t,status:'succeeded'}));renderTasks(STATE)});
  assert(await page.locator('[data-task-show-all]').isVisible());
  await page.locator('[data-task-show-all]').click();
  assert.equal(await page.locator('#taskFilter').inputValue(),'all');
  assert.equal(await page.locator('#taskList .task-item').count(),state.tasks.length);
  await page.evaluate(()=>{STATE.tasks=[];renderTasks(STATE)});
  assert.equal(await page.locator('[data-task-show-all]').count(),0);
  assert((await page.locator('#taskList').textContent()).includes('暂无任务记录'));
  await page.evaluate(()=>{STATE.tasks=window.auditTasks;renderTasks(STATE)});
  checks.push('empty task filters offer a working view-all action without false empty actions');

  for (const width of [320, 390, 768]) {
    const ctx = await browser.newContext({viewport: {width, height: 900}, reducedMotion: 'reduce'}), mobile = await ctx.newPage();
    mobile.on('pageerror', error => errors.push(error.message));
    await mobile.goto(url);await mobile.waitForSelector('#accountCards .acc-card');
    for (const tab of ['accounts', 'panels', 'activity', 'settings']) {
      await mobile.locator(`#tab-${tab}`).click();
      if (tab === 'activity') {historyFails = true;await mobile.evaluate(() => refreshHistory());await mobile.waitForFunction(() => !historyLoading);}
      assert(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width}px ${tab} horizontal overflow`);
      if(tab === 'settings' && width <= 640) {
        assert.equal(await mobile.locator('#maintenanceSettings').getAttribute('open'), null);
        assert.equal(await mobile.locator('#advancedSettings').getAttribute('open'), null);
        const save = await mobile.locator('#saveRow').boundingBox(), nav = await mobile.locator('#farmNav').boundingBox();
        assert(save.y >= 0 && save.y + save.height <= nav.y, 'save bar must sit above mobile navigation');
        await mobile.screenshot({path:path.join(out,width+'-settings-collapsed.png'),fullPage:false});
        assert(await mobile.locator('#settingsBackup #btnCfgExport').count());
        assert(await mobile.locator('#settingsBackup #exportBundle').count());
        await mobile.evaluate(()=>{const input=document.querySelector('#f_maxConcurrent');input.value='0';input.dispatchEvent(new Event('input',{bubbles:true}))});
        const beforeSave=count('/api/config');
        await mobile.locator('#btnSave').click();
        assert.equal(count('/api/config'),beforeSave,'invalid hidden settings must not be submitted');
        assert.equal(await mobile.locator('#advancedSettings').getAttribute('open'),'');
        assert.equal(await mobile.evaluate(()=>document.activeElement.id),'f_maxConcurrent');
        assert((await mobile.locator('#settingsSaveStatus').textContent()).includes('未保存'));
        await mobile.locator('#f_maxConcurrent').fill('3');
        await mobile.locator('#advancedSettings > summary').click();
        await mobile.locator('#maintenanceSettings > summary').click();
        await mobile.locator('#advancedSettings > summary').click();
        const fields = await mobile.locator('#cfg .setting-item>.field').evaluateAll(elements => elements.map(field => {
          const label = field.previousElementSibling.getBoundingClientRect(), box = field.getBoundingClientRect(), group = field.parentElement.getBoundingClientRect();
          const input = field.querySelector('input,select').getBoundingClientRect();
          return {labelBottom: label.bottom, top: box.top, width: box.width, groupWidth: group.width, inputHeight: input.height};
        }));
        assert.equal(fields.length, 7, 'all numeric and strategy fields must be measured');
        assert(fields.every(f => f.top >= f.labelBottom && f.width > f.groupWidth * .8 && f.inputHeight >= 44), `${width}px settings must stack fields with readable full-width help: ${JSON.stringify(fields)}`);
      }
      await mobile.screenshot({path: path.join(out, `${width}-${tab}.png`), fullPage: true});
      if(tab==='settings'&&width<=640){
        await mobile.locator('#settingsBackup').scrollIntoViewIfNeeded();
        const bar=await mobile.locator('#saveRow').boundingBox(),nav=await mobile.locator('#farmNav').boundingBox();
        assert(bar.y>=0&&bar.y+bar.height<=nav.y,'scrolling to backups must keep save controls above navigation');
        await mobile.locator('#tab-accounts').click();assert.equal(await mobile.locator('#saveRow').isVisible(),false);
      }
      if(tab==='panels'){
        await mobile.locator('[data-act="edit"]').first().click();
        await mobile.locator('#pf_authMode').selectOption('admin');
        const layout=await mobile.locator('#pf_priorityHint').evaluate(el=>({hint:el.getBoundingClientRect().toJSON(),input:document.querySelector('#pf_priority').getBoundingClientRect().toJSON()}));
        assert(layout.hint.top>=layout.input.bottom&&Math.abs(layout.hint.width-layout.input.width)<2,'priority help must align below the input');
        const beforeInvalid=count('/api/config');await mobile.locator('#pf_priority').fill('0');await mobile.locator('#pfSave').click();
        assert.equal(count('/api/config'),beforeInvalid,'invalid priority must not save or throw');
        await mobile.locator('#pf_priority').fill('1');
        await mobile.locator('#panelForm').screenshot({path:path.join(out,width+'-panel-edit.png')});
        await mobile.locator('#pfCancel').click();
        assert.equal(await mobile.locator('#panelForm').isVisible(),false);
      }
      historyFails = false;
    }
    await ctx.close();
  }
  checks.push('320/390/768px all-tab layouts including retry controls and readable settings fields');
  assert.deepEqual(errors, []);
  fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify({passed: true, checks, errors}, null, 2));
  console.log(`Global UI details passed: ${checks.length} behavior/layout groups`);
})().catch(async error => {
  console.error(error);
  if (page && !page.isClosed()) await page.screenshot({path: path.join(out, 'failure.png'), fullPage: true}).catch(() => {});
  process.exitCode = 1;
}).finally(async () => {
  await browser?.close();server?.closeAllConnections();server?.close();
});
