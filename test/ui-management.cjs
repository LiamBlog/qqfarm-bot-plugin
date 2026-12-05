const assert = require('node:assert/strict')
const { join } = require('node:path')

async function checkManagementUI(page, { farmURL, levelURL, output, width }) {
  const get = async path => {
    const response = await page.request.get(farmURL + path)
    assert.equal(response.status(), 200, await response.text())
    return response.json()
  }
  const { csrf } = await get('levelup/api/session')
  const post = async (path, data, revision) => {
    const response = await page.request.post(farmURL + path, {
      headers: { 'X-CSRF-Token': csrf, ...(revision ? {'If-Match': revision} : {}) }, data,
    })
    assert.equal(response.status(), 200, await response.text())
    return response.json()
  }
  const clickResponse = async (selector, path, status=200) => {
    const waiting = page.waitForResponse(r => r.url() === farmURL + path && r.request().method() === 'POST')
    await page.locator(selector).click()
    const response = await waiting
    assert.equal(response.status(), status, await response.text())
    return response.json()
  }
  const confirm = async () => {
    await page.locator('#actionConfirm[open]').waitFor()
    await page.locator('#actionConfirmAccept').click()
  }
  const loadPlan = async () => {
    await clickResponse('#loadPlan', 'levelup/api/plan')
    await page.waitForFunction(() => !document.getElementById('loadPlan').disabled)
  }
  const backup = await get('api/backup/export')
  assert.equal(backup.schema, 1)
  assert(backup.levelup && backup.routing && backup.remarks)
  assert(!JSON.stringify(backup).includes('farm-access-code'))

  await page.locator('#projectsTab').click()
  await page.locator('#projectAccount').selectOption('10001:0')
  await page.locator('#accountPlan > summary').click()
  await loadPlan()
  await page.locator('#planTime').fill('09:15')
  await page.locator('#planEnabled').check()
  await page.locator('#projectAccount').selectOption('10001:3')
  await loadPlan()
  await page.locator('#projectAccount').selectOption('10001:0')
  assert.equal(await page.locator('#planTime').inputValue(), '09:15', 'per-account draft survives account switch')
  const plan = await clickResponse('#savePlan', 'levelup/api/plan')
  assert.equal(plan.settings.schedule_time, '09:15')
  assert.equal(plan.settings.schedule_enabled, true)
  await page.waitForFunction(() => !document.getElementById('loadPlan').disabled)
  await page.locator('#accountPlan').scrollIntoViewIfNeeded()
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `plan layout at ${width}px`)
  await page.screenshot({path:join(output,`plan-${width}.png`)})

  if (width === 1440) {
    await post('levelup/api/plan', {qq:10001,protocol_id:0,save:true,revision:plan.revision,
      tasks:plan.selected_tasks,schedule_enabled:true,schedule_time:'08:50'})
    await page.locator('#planTime').fill('09:16')
    await clickResponse('#savePlan', 'levelup/api/plan', 409)
    assert.equal(await page.locator('#planTime').inputValue(), '09:16', 'plan conflict preserves draft')
    await page.waitForFunction(() => !document.getElementById('loadPlan').disabled)
    await page.locator('#loadPlan').click()
    const reloaded = page.waitForResponse(levelURL + 'api/plan')
    await confirm()
    await reloaded
    await page.waitForFunction(() => document.getElementById('planTime').value === '08:50')

    // A read started on another account must not overwrite the currently selected plan.
    let release, requested
    const hold = new Promise(resolve => {release=resolve})
    const started = new Promise(resolve => {requested=resolve})
    await page.route(levelURL+'api/plan', async route => {
      const response=await route.fetch();requested();await hold;await route.fulfill({response})
    }, {times:1})
    await page.locator('#loadPlan').click()
    await started
    await page.locator('#projectAccount').selectOption('10001:3')
    release()
    await page.waitForFunction(() => !document.getElementById('loadPlan').disabled)
    assert.equal(await page.locator('#planFields').isVisible(), false)
    await page.locator('#projectAccount').selectOption('10001:0')
    await loadPlan()
  }
  const paused = await clickResponse('#pausePlan', 'levelup/api/plan')
  assert.equal(paused.settings.schedule_enabled, false)
  await page.waitForFunction(() => !document.getElementById('loadPlan').disabled)

  if (width === 1440) {
    // Level config uses the revision captured when editing, even if status polling advances.
    const level = await get('levelup/api/status')
    await page.locator('#policyTab').click()
    await page.locator('#quickLogin').setChecked(!level.config.quick_login)
    await post('levelup/api/config', {...level.config,session_minutes:10}, level.revision)
    await page.evaluate(() => window.levelupUI.reload())
    await clickResponse('#saveConfig','levelup/api/config',409)
    assert.equal(await page.locator('#quickLogin').isChecked(), !level.config.quick_login)
    await page.locator('#resetConfig').click()
    await page.waitForFunction(() => document.getElementById('saveConfig').disabled && document.getElementById('sessionMinutes').value === '10')

    await page.locator('#tab-settings').click()
    const farm = await get('api/state')
    await page.locator('#f_staleHours').fill('27')
    await post('api/config',{expectedRevision:farm.config_revision,farm:{staleHours:26}})
    await clickResponse('#btnSave','api/config',409)
    assert.equal(await page.locator('#f_staleHours').inputValue(),'27')
    await page.locator('#reloadSettings').click()
    await confirm()
    await page.waitForFunction(() => document.getElementById('f_staleHours').value === '26' && !document.getElementById('f_staleHours').disabled)

    await page.locator('#tab-accounts').click()
    await page.locator('#routingDetails > summary').click()
    const routing = await get('api/state')
    await page.locator('#newGroupName').fill('页面草稿')
    await page.locator('#addGroup').click()
    await post('api/routing',{expectedRevision:routing.routing_revision,routing:{...routing.routing,groups:{...routing.routing.groups,外部保存:[]}}})
    await clickResponse('#saveRouting','api/routing',409)
    assert.match(await page.locator('#groupRoutes').textContent(),/页面草稿/)
    await page.locator('#reloadRouting').click()
    await confirm()
    await page.waitForFunction(() => document.getElementById('groupRoutes').textContent.includes('外部保存'))
    assert(!((await page.locator('#groupRoutes').textContent()).includes('页面草稿')))
  }

  await page.locator('#tab-settings').click()
  const imported = structuredClone(backup)
  imported.remarks['10001']='备份恢复测试'
  const file = {name:'settings.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(imported))}
  await page.locator('#bundleFile').setInputFiles(file)
  await page.locator('#actionConfirm[open]').waitFor()
  await page.locator('#actionConfirmCancel').click()
  await page.waitForFunction(() => !document.getElementById('importBundle').disabled)
  assert.notEqual((await get('api/backup/export')).remarks['10001'],'备份恢复测试','cancel must not restore')

  if(width===1440){
    await page.locator('#bundleFile').setInputFiles(file)
    await page.locator('#actionConfirm[open]').waitFor()
    const state=await get('api/state')
    await post('api/config',{expectedRevision:state.config_revision,farm:{staleHours:28}})
    const failed=page.waitForResponse(farmURL+'api/backup/restore')
    await confirm()
    assert.equal((await failed).status(),409,'changed settings invalidate restore preview')
    await page.waitForFunction(() => !document.getElementById('importBundle').disabled)
    assert.notEqual((await get('api/backup/export')).remarks['10001'],'备份恢复测试')
  }

  let releaseRestore, restoreStarted
  const heldRestore = new Promise(resolve=>{releaseRestore=resolve})
  const startedRestore = new Promise(resolve=>{restoreStarted=resolve})
  await page.route(farmURL+'api/backup/restore',async route=>{restoreStarted();await heldRestore;await route.continue()}, {times:1})
  await page.locator('#bundleFile').setInputFiles(file)
  await confirm()
  await startedRestore
  try {
    assert.equal(await page.locator('#f_staleHours').isDisabled(),true)
    assert.equal(await page.locator('#routingDetails').evaluate(el=>el.inert),true)
    assert.equal(await page.locator('#panel-levelup').evaluate(el=>el.inert),true)
  } finally { releaseRestore() }
  await page.waitForFunction(() => document.getElementById('bundleStatus').textContent.startsWith('全部设置已恢复') && !document.getElementById('importBundle').disabled)
  assert.equal((await get('api/backup/export')).remarks['10001'],'备份恢复测试')
  await page.locator('#settingsBackup').scrollIntoViewIfNeeded()
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `backup layout at ${width}px`)
  await page.screenshot({path:join(output,`backup-${width}.png`)})

  await page.locator('#tab-activity').click()
  await page.locator('#taskFilter').selectOption('all')
  await page.locator('#taskList .task-item').filter({hasText:'等级补挂'}).first().waitFor()
  assert.match(await page.locator('#taskList').textContent(), /耗时.*秒/s)
  assert.match(await page.locator('#taskList').textContent(), /已确认/)
  await page.locator('#taskList .task-item').filter({hasText:'等级补挂'}).first().scrollIntoViewIfNeeded()
  await page.screenshot({path:join(output,`tasks-${width}.png`)})

  const preview=await post('api/backup/preview',{bundle:backup})
  await post('api/backup/restore',{bundle:backup,expected:preview.expected,fingerprint:preview.fingerprint})
  await page.evaluate(async()=>{await load();await window.levelupUI.reload()})
  await page.locator('#tab-levelup').click()
}

module.exports={checkManagementUI}
