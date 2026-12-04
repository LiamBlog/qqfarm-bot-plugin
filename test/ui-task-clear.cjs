const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const assert = require('node:assert/strict');
const {chromium} = require('playwright');
const repo = path.resolve(__dirname, '..');
const out = process.env.QQFARM_UI_TASK_CLEAR_OUTPUT || path.join(repo, 'test-results', 'ui-task-clear');
fs.mkdirSync(out, {recursive: true});
const now=Date.now(),primary={label:'主面板',baseUrl:'http://primary.example.test',mode:'token',hasToken:true,hasAuth:true},backup={label:'备用面板',baseUrl:'http://backup.example.test',mode:'code',hasCode:true,hasAuth:true};
const state={version:'3.8.5',ipc_ready:true,instance_id:'mock-ui',data_path:'/data',now,config:{enabled:true,pushOnLogin:true,refreshMinutes:0,staleHours:12,autoRepair:true,repairMinutes:30,alertFails:3,webhook:'',panels:[primary,backup],activePanel:0},accounts:Array.from({length:8},(_,i)=>({self_id:10001+i,protocol_id:i===0?0:i,nickname:['春日农场','晚风牧场','小麦计划'][i]||`农场账号${i+1}`,remark:'',online:i<6,platform:'android',level:20+i,friend_count:30,group_count:3,code_age_ms:i===2?null:3600000})),panels:[{...primary,ok:true,ms:36,checkedAt:now,accounts:[{uin:'10001',running:true,hasCode:true}]},{...backup,ok:false,authBlocked:true,error:'凭据失效',accounts:[],checkedAt:now}],routing:{groups:{日常:[primary.baseUrl]},accounts:{'10001:0':{group:'日常',paused:false,targets:[]}}},sources:{accountsAt:now,accountsStale:false},stats:{todayOk:222,todayFail:7,todaySkipped:9,todayAttempts:238,definition:'按执行次数累计'},tasks:[{id:'failed-1',self_id:10001,protocol_id:0,panel:'备用面板',panel_url:backup.baseUrl,source:'manual',status:'failed',stage:'请检查凭据',attempt:1,max_attempts:4,updated_at:now,error:'认证失败'},{id:'waiting-1',self_id:10003,protocol_id:2,panel:'主面板',source:'manual',status:'retry_wait',stage:'等待重试',attempt:1,max_attempts:4,updated_at:now,next_at:now+30000}],history:[],schedule:{},retries:[]};

const active = new Set(['queued', 'running', 'retry_wait']);
const originalTasks = ['succeeded', 'skipped', 'failed', 'cancelled', 'interrupted', ...active].map((status, i) => ({
  ...state.tasks[0], id: `task-${status}`, nickname: `日志测试 ${i + 1}`, status,
  stage: status, error: status === 'failed' ? '认证失败' : '',
}));
let tasks = structuredClone(originalTasks), revision = 1, fullState = true, clearFails = false;
let delayTaskRead = false, server, browser;
const calls = [], errors = [];
delete state.tasks;
const summary = () => ({
  active: tasks.filter(t => active.has(t.status)).length,
  failed: tasks.filter(t => ['failed', 'interrupted'].includes(t.status)).length,
  clearable: tasks.filter(t => !active.has(t.status)).length,
  total: tasks.length, revision,
});
const snapshot = () => ({...state, task_summary: summary(), ...(fullState ? {tasks} : {})});
const clearCalls = () => calls.filter(c => c.path === '/api/tasks/clear');

(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => raw += c);
    req.on('end', () => {
      const url = new URL(req.url, 'http://mock');
      calls.push({path: url.pathname, method: req.method});
      const send = (status, value) => {
        res.writeHead(status, {'Content-Type': 'application/json'});
        res.end(JSON.stringify(value));
      };
      if (url.pathname === '/api/state') return send(200, snapshot());
      if (url.pathname === '/api/tasks') {
        const captured = structuredClone(tasks);
        const finish = () => { calls.push({path: 'task-read-finished'}); send(200, {tasks: captured}); };
        return delayTaskRead ? setTimeout(finish, 800) : finish();
      }
      if (url.pathname === '/api/tasks/clear') {
        assert.equal(req.method, 'POST');
        assert.deepEqual(JSON.parse(raw), {});
        return setTimeout(() => {
          if (clearFails) return send(500, {error: '模拟保存失败'});
          const previous = tasks.length;
          tasks = tasks.filter(t => active.has(t.status));
          revision++;
          send(200, {ok: true, removed: previous - tasks.length, tasks, task_summary: summary()});
        }, 150);
      }
      if (url.pathname.startsWith('/api/history')) return send(200, {items: [], total: 0, offset: 0, limit: 50});
      if (url.pathname.startsWith('/api/')) return send(200, {ok: true});
      const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      if (!['index.html', 'enhancements.js', 'enhancements.css'].includes(file)) {res.writeHead(404); return res.end();}
      res.writeHead(200, {'Content-Type': file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html;charset=utf-8'});
      res.end(fs.readFileSync(path.join(repo, 'web', file)));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  browser = await chromium.launch({channel: process.env.QQFARM_BROWSER_CHANNEL || 'msedge', headless: true});
  const context = await browser.newContext({viewport: {width: 1440, height: 1000}, reducedMotion: 'reduce'});
  const page = await context.newPage();
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', async d => {errors.push('Unexpected native dialog'); await d.dismiss();});
  const url = `http://127.0.0.1:${server.address().port}/`;
  await page.goto(url);
  await page.waitForSelector('#accounts .btnPush');
  await page.locator('#tab-activity').click();
  await page.locator('#taskFilter').selectOption('all');
  assert.equal(await page.locator('#taskList .task-item').count(), 8);
  assert.equal(await page.locator('#clearTasks').isEnabled(), true);

  await page.locator('#clearTasks').click();
  await page.locator('#actionConfirm').waitFor({state: 'visible'});
  assert((await page.locator('#actionConfirmMessage').textContent()).includes('等待重试'));
  assert((await page.locator('#actionConfirmMessage').textContent()).includes('今日统计'));
  assert((await page.locator('#actionConfirmMessage').textContent()).includes('无法恢复'));
  assert.equal(await page.locator('#actionConfirmAccept').evaluate(el => el.classList.contains('is-danger')), true);
  assert.equal(clearCalls().length, 0, 'opening confirmation must not clear logs');
  await page.locator('#actionConfirmCancel').click();
  assert.equal(clearCalls().length, 0, 'cancelling must not clear logs');
  assert.equal(tasks.length, 8);

  clearFails = true;
  await page.locator('#clearTasks').click();
  await page.locator('#actionConfirmAccept').click();
  await page.waitForFunction(() => tasksClearing);
  assert.equal(await page.locator('#clearTasks').isDisabled(), true);
  await page.waitForFunction(() => !tasksClearing);
  assert.equal(tasks.length, 8, 'failed clear must preserve server logs');
  assert.equal(await page.locator('#taskList .task-item').count(), 8, 'failed clear must preserve displayed logs');
  assert.equal(await page.locator('#clearTasks').isEnabled(), true, 'failed clear must allow retry');
  assert((await page.locator('body').textContent()).includes('模拟保存失败'));

  // Production uses summary-only state and loads task details separately.
  clearFails = false; fullState = false;
  await page.reload();
  await page.locator('#tab-activity').click();
  await page.waitForFunction(() => taskDetails.length === 8 && !taskFetch);
  await page.locator('#taskFilter').selectOption('all');
  delayTaskRead = true;
  await page.evaluate(() => { void refreshTasks(true); });
  await page.waitForFunction(() => !!taskFetch);
  const pendingIndex = calls.length;
  await page.locator('#clearTasks').click();
  await page.locator('#actionConfirmAccept').click();
  await page.waitForFunction(() => tasksClearing);
  await page.evaluate(() => document.querySelector('#clearTasks').click());
  await page.waitForFunction(() => !tasksClearing);
  delayTaskRead = false;
  assert.equal(clearCalls().length, 2, 'busy clear button must prevent duplicate submissions');
  const afterPending = calls.slice(pendingIndex);
  assert(afterPending.findIndex(c => c.path === 'task-read-finished') < afterPending.findIndex(c => c.path === '/api/tasks/clear'), 'pending reads must finish before clearing');
  assert.deepEqual(tasks.map(t => t.status), [...active], 'all active task types must be retained');
  assert.equal(await page.locator('#taskList .task-item').count(), 3);
  assert.equal(await page.locator('#clearTasks').isDisabled(), true);
  assert.equal(await page.locator('#retryFailed').isDisabled(), true);
  assert((await page.locator('#taskSummary').textContent()).includes('3 进行中 · 0 失败或中断 · 3 项'));
  assert.equal(await page.locator('#stTodaySuccess').textContent(), '222');
  assert((await page.locator('body').textContent()).includes('已清理 5 条已结束任务日志'));
  await page.reload();
  await page.locator('#tab-activity').click();
  await page.waitForFunction(() => taskDetails.length === 3 && !taskFetch);
  assert.equal(await page.locator('#clearTasks').isDisabled(), true, 'reload must keep deleted logs absent');

  tasks = []; revision++;
  await page.evaluate(() => load());
  await page.waitForFunction(() => !taskFetch && taskDetails.length === 0);
  assert.equal(await page.locator('#clearTasks').isDisabled(), true);
  assert((await page.locator('#taskList').textContent()).includes('当前筛选没有任务'));

  tasks = structuredClone(originalTasks); revision++;
  await page.evaluate(() => load());
  await page.waitForFunction(() => !taskFetch && taskDetails.length === 8);
  await page.locator('#taskFilter').selectOption('all');
  await page.locator('#taskCenter').screenshot({path: path.join(out, 'desktop-task-center.png')});
  for (const width of [320, 390, 768]) {
    const mobileContext = await browser.newContext({viewport: {width, height: 844}, reducedMotion: 'reduce'});
    const mobile = await mobileContext.newPage();
    mobile.on('pageerror', e => errors.push(e.message));
    await mobile.goto(url);
    await mobile.locator('#tab-activity').click();
    await mobile.waitForFunction(() => taskDetails.length === 8 && !taskFetch);
    await mobile.locator('#taskFilter').selectOption('all');
    assert(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width}px horizontal overflow`);
    const button = await mobile.locator('#clearTasks').boundingBox();
    assert(button.x >= 0 && button.x + button.width <= width, `${width}px clear action exceeds viewport`);
    await mobile.locator('#taskCenter').screenshot({path: path.join(out, `${width}-task-center.png`)});
    await mobile.locator('#clearTasks').click();
    await mobile.locator('#actionConfirm').waitFor({state: 'visible'});
    const dialog = await mobile.locator('#actionConfirm').boundingBox();
    assert(dialog.x >= 0 && dialog.y >= 0 && dialog.x + dialog.width <= width && dialog.y + dialog.height <= 844, `${width}px confirmation exceeds viewport`);
    await mobile.screenshot({path: path.join(out, `${width}-confirmation.png`), fullPage: true});
    await mobile.locator('#actionConfirmCancel').click();
    await mobileContext.close();
  }
  assert.deepEqual(errors, []);
  fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify({passed: true, checks: [
    'full and summary-only state', 'confirmation and cancellation', 'persistence error preserves logs',
    'pending task read cannot restore cleared logs', 'duplicate clear prevention', 'active tasks retained',
    'task summary and retry state refreshed', 'daily counters preserved', 'reload and empty state',
    '320/390/768px layout and confirmation',
  ]}, null, 2));
  console.log('Task log cleanup UI regression passed: 10 behavior/layout groups');
})().catch(error => {console.error(error); process.exitCode = 1;}).finally(async () => {
  await browser?.close();
  server?.close();
});
