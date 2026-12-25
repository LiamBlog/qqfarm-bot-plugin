/**
 * Go 版插件联调：模拟萌卡NT 框架宿主 + qq-farm-bot 面板，驱动 dist 构建产物。
 * 用法：bash build.sh && node test/ipc-host.mjs
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import readline from 'node:readline'
import http from 'node:http'

const PKG = process.env.QQFARM_TEST_PACKAGE || fileURLToPath(new URL('../dist/package-linux-amd64', import.meta.url))
const ENTRY = join(PKG, 'bin', process.platform === 'win32' ? 'qqfarm-bot.exe' : 'qqfarm-bot')
const PLUGIN_ID = 'qqfarm-bot'
// 版本从构建产物清单读取，CI 用开发版本号也能跑
const VERSION = JSON.parse(readFileSync(join(PKG, 'mengka-plugin.json'), 'utf8')).version
const INSTANCE_ID = 'go-test-001'
const FARM_ACCESS_CODE = 'farm-access-code'
const FARM_SESSION_TOKEN = 'farm-session-token-abc'
const MANAGED_TOKEN = 'test-managed-admin-token'
const LEVELUP_BOT = 10000001
const LEVELUP_FRIEND = 20000002

const results = []
let farmAccounts = [{ id: 'acc-1', name: 'QQ10001', qq: '10001', uin: '10001', code: 'OLD_CODE', platform: 'qq', running: true }]
let failOnce = 0
let failAll = false
let postCount = 0
let forcedCode = ''
let accountReadDelay=0
let frameworkBotOnline = true
let hello = null
let actions = 0
const levelupReplies = []
const levelupRuns = []
let pendingLevelupRun
const levelupSettings = new Map()
const settingsFor = params => {
  const key = params.self_id + ':' + params.protocol_id
  if (!levelupSettings.has(key)) levelupSettings.set(key, { schedule_enabled: false, schedule_time: '04:00', selected_tasks: ['签到', '浏览动态'] })
  return levelupSettings.get(key)
}

const summarize = (label, ok, detail = '') => {
  results.push(ok)
  console.error(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`)
}
const waitFor=async(fn)=>{const end=Date.now()+4000;while(Date.now()<end){if(await fn())return true;await new Promise(r=>setTimeout(r,25))}return false}
const delay = ms => new Promise(r => setTimeout(r, ms))
// A panel write can finish before the queued task is marked terminal.
// Wait for the worker before mutating the fixture for the next scenario.
const waitForTasksIdle=()=>waitFor(async()=>{
  const data=await managedFetch(`${BASE}/api/tasks`).then(r=>r.json())
  return Array.isArray(data.tasks)&&data.tasks.every(t=>!['queued','running','retry_wait'].includes(t.status))
})

/* ---------- 模拟 farm-bot 面板 ---------- */
const farm = http.createServer((req, res) => {
  let raw = ''
  req.on('data', c => { raw += c })
  req.on('end', () => {
    let body = {}
    try { body = raw ? JSON.parse(raw) : {} } catch {}
    const send = (status, obj) => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(obj))
    }
    if (req.url === '/api/login' && req.method === 'POST') {
      if (body.code !== FARM_ACCESS_CODE) return send(401, { ok: false, error: 'Code 不正确' })
      res.setHeader('Set-Cookie', `farm_admin_session=${FARM_SESSION_TOKEN}; Path=/; HttpOnly`)
      return send(200, { ok: true, data: { username: 'admin' } })
    }
    if (req.headers['x-admin-token'] !== FARM_SESSION_TOKEN) return send(401, { ok: false, error: 'Unauthorized' })
    if (req.url === '/api/accounts' && req.method === 'POST' && (failAll || failOnce > 0)) {
      if (!failAll) failOnce -= 1
      return send(500, { ok: false, error: 'upstream boom' })
    }
    if (req.url === '/api/accounts' && req.method === 'GET') {if(accountReadDelay)return setTimeout(()=>send(200,{ok:true,data:{accounts:farmAccounts}}),accountReadDelay);return send(200,{ok:true,data:{accounts:farmAccounts}})}
    if (req.url === '/api/accounts' && req.method === 'POST') {
      postCount += 1
      const idx = farmAccounts.findIndex(a => a.id === body.id)
      if (idx >= 0) Object.assign(farmAccounts[idx], body, { running: true })
      else farmAccounts.push({ id: `acc-${farmAccounts.length + 1}`, ...body, running: true })
      return send(200, { ok: true, data: { accounts: farmAccounts } })
    }
    send(404, { ok: false, error: 'Not Found' })
  })
})
await new Promise(r => farm.listen(0, '127.0.0.1', r))
const farmPort = farm.address().port
const farmURL = `http://127.0.0.1:${farmPort}`

/* ---------- 启动插件 ---------- */
const dataDir = mkdtempSync(join(tmpdir(), 'mengka-go-'))
writeFileSync(join(dataDir, 'config.json'), JSON.stringify({
  // 旧版单面板结构，验证自动迁移
  farm: { enabled: true, baseUrl: farmURL, accessCode: FARM_ACCESS_CODE, pushOnLogin: true, refreshMinutes: 0 },
}, null, 2))
const connectionFile = join(dataDir, 'connection.json')
writeFileSync(connectionFile, JSON.stringify({
  schema: 1, transport: 'native-ipc-v1', framework_api: '3.0.0',
  instance_id: INSTANCE_ID, data_directory: dataDir,
}))

const adminTokenFile = join(dataDir, 'admin-token')
writeFileSync(adminTokenFile, MANAGED_TOKEN)

const ADMIN_PORT = 21000 + (process.pid % 20000)
const BASE = `http://127.0.0.1:${ADMIN_PORT}`
const managedFetch = (url, options = {}) => fetch(url, {
  ...options,
  headers: { ...options.headers, 'x-mengka-managed-token': MANAGED_TOKEN },
})

const child = spawn(ENTRY, [], {
  cwd: PKG,
  env: {
    ...process.env,
    MENGKA_PLUGIN_CONNECTION_FILE: connectionFile,
    MENGKA_PLUGIN_ADMIN_PORT: String(ADMIN_PORT),
    MENGKA_PLUGIN_ADMIN_HOST: '127.0.0.1',
    MENGKA_PLUGIN_ADMIN_TOKEN_FILE: adminTokenFile,
    FARM_ACCESS_CODE,
  },
  stdio: ['pipe', 'pipe', 'inherit'],
})
child.on('exit', code => console.error(`插件进程退出：code=${code}`))

const send = frame => child.stdin.write(`${JSON.stringify(frame)}\n`)
readline.createInterface({ input: child.stdout }).on('line', line => {
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (msg.type === 'hello') {
    hello = msg
    send({ type: 'ready', transport: 'native-ipc-v1', api_version: '1', framework_api: '3.0.0', plugin_id: PLUGIN_ID, instance_id: INSTANCE_ID })
    return
  }
  if (msg.type === 'action') {
    actions += 1
    if (msg.action === 'get_bot_list') {
      return send({
        type: 'action_result', id: msg.id, ok: true, data: [
          { self_id: 10001, nickname: 'MockBot', online: frameworkBotOnline, level: 42, friend_count: 10, group_count: 3, protocol: { id: 0, platform: 'android', version: '8.9.63' } },
          { self_id: 10001, nickname: 'MockLinux', online: true, protocol: { id: 2, platform: 'PC', type: 'Linux' } },
          { self_id: 10002, nickname: 'MockPC', online: true, protocol: { id: 1, platform: 'windows' } },
        ],
      })
    }
    if (msg.action === 'get_account_management_context') {
      const pad = { id: 0, platform: 'Android', type: 'Pad', state: true }
      const linux = { id: 2, platform: 'PC', type: 'Linux', state: true }
      const alternatePad = { ...pad, id: 3 }
      return send({
        type: 'action_result', id: msg.id, ok: true,
        data: {
          api_version: 2, scope: 'framework',
          accounts: [
            { self_id: LEVELUP_BOT, protocol: pad, device: { id: 1 }, status: 1, nt: 1, level: 42 },
            { self_id: LEVELUP_FRIEND, protocol: pad, device: { id: 2 }, status: 1, nt: 1, level: 42 },
            { self_id: 10001, protocol: pad, device: { id: 3 }, status: 1, nt: 1, level: 42 },
            { self_id: 10001, protocol: alternatePad, device: { id: 4 }, status: 1, nt: 1, level: 42 },
          ],
          protocols: [pad, linux, alternatePad],
        },
      })
    }
    if (msg.action === 'level_task_management') {
      if (msg.params.operation === 'settings') {
        const settings = settingsFor(msg.params)
        Object.assign(settings, { selected_tasks: msg.params.tasks, schedule_enabled: msg.params.schedule_enabled, schedule_time: msg.params.schedule_time })
        if (msg.params.pc_protocol_id !== undefined) settings.pc_protocol_id = msg.params.pc_protocol_id
        return send({ type: 'action_result', id: msg.id, ok: true, data: { settings, supported_tasks: ['签到', '浏览动态'] } })
      }
      if (msg.params.operation === 'status') {
        return send({ type: 'action_result', id: msg.id, ok: true, data: {
          status: pendingLevelupRun ? 'running' : 'idle', supported_tasks: ['签到', '浏览动态'],
          settings: settingsFor(msg.params),
        } })
      }
      if (msg.params.operation === 'panel') {
        return send({ type: 'action_result', id: msg.id, ok: true, data: {
          cached: false,
          payload: { self_id: msg.params.self_id, extra_info: { extra_task_list: [
            { title: '签到', is_done: true }, { title: '浏览动态', is_done: false },
          ] } },
          state: { status: 'idle', supported_tasks: ['签到', '浏览动态'],
            settings: settingsFor(msg.params) },
        } })
      }
      if (msg.params.operation === 'run') {
        levelupRuns.push(msg)
        pendingLevelupRun = msg.id
        return
      }
    }
    if (msg.action === 'send_friend_msg') {
      levelupReplies.push(msg.params)
      return send({ type: 'action_result', id: msg.id, ok: true, data: { success: true, message_id: 42 } })
    }
    if (msg.action === 'get_qq_classic_farm_code') {
      return send({ type: 'action_result', id: msg.id, ok: true, data: { code: forcedCode || `FARM_CODE_${msg.params.self_id}` } })
    }
    return send({ type: 'action_result', id: msg.id, ok: false, error: `未实现的 action：${msg.action}` })
  }
})

await delay(1200)
summarize('hello 握手字段正确', hello?.plugin_id === PLUGIN_ID && hello?.version === VERSION && hello?.api_version === '1',
  hello ? `v${hello.version}` : '未收到 hello')

const health = await managedFetch(`${BASE}/api/managed/health`).then(r => r.json()).catch(() => null)
summarize('框架闸门 /api/managed/health', health?.active === true, health ? JSON.stringify(health) : '无响应')

const state = await managedFetch(`${BASE}/api/state`).then(r => r.json()).catch(() => null)
summarize('state 返回 Android 和 Linux QQ，排除 Windows', Array.isArray(state?.accounts) && state.accounts.length === 2 && state.accounts[0].platform === 'android' && state.accounts[1].protocol_type === 'Linux',
  state ? `accounts=${state.accounts.length}` : '无响应')
summarize('旧版单面板配置自动迁移', state?.config?.panels?.length === 1 && state.config.panels[0].baseUrl === farmURL, '')

const levelupBase = BASE + '/levelup/'
const levelupPage = await managedFetch(levelupBase, {redirect:'manual'})
const integratedPage = await managedFetch(BASE + '/').then(r => r.text())
const deniedLevelup = await fetch(levelupBase + 'api/status')
const levelupStatus = () => managedFetch(levelupBase + 'api/status').then(r => r.json())
const defaultLevelup = await levelupStatus()
summarize('等级加速在托管主界面内，旧链接保留实例代理前缀', state?.levelup_available === true && levelupPage.status === 307 && levelupPage.headers.get('location') === '../?tab=levelup' && integratedPage.includes('id="tab-levelup"') && integratedPage.includes('id="botQQ"'))
summarize('等级 API 须经托管鉴权且默认未配置', deniedLevelup.status === 403 && defaultLevelup.bot_state === 'unconfigured')

const { csrf } = await managedFetch(levelupBase + 'api/session').then(r => r.json())
const levelupConfig = { bot_qq: LEVELUP_BOT, bot_protocol_id: 0, pad_protocol_id: 0, linux_protocol_id: 2, session_minutes: 5 }
const saveLevelup = headers => managedFetch(levelupBase + 'api/config', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...headers },
  body: JSON.stringify(levelupConfig),
})
const noCSRF = await saveLevelup({})
const crossSite = await saveLevelup({ 'X-CSRF-Token': csrf, 'Sec-Fetch-Site': 'cross-site' })
summarize('等级配置拒绝缺少 CSRF 令牌及跨站写入', noCSRF.status === 403 && crossSite.status === 403)
const savedLevelup = await saveLevelup({ 'X-CSRF-Token': csrf, 'X-MKNT-Web-Request': '1', 'If-Match': defaultLevelup.revision }).then(r => r.json())
const levelupConfigPath = join(dataDir, 'levelup', 'config.json')
const persistedLevelup = existsSync(levelupConfigPath) ? JSON.parse(readFileSync(levelupConfigPath, 'utf8')) : null
summarize('等级配置写入独立目录并保留协议 ID 0', savedLevelup.ok === true && persistedLevelup?.bot_protocol_id === 0 && (await levelupStatus()).bot_state === 'online', savedLevelup.message)

const sendLevelup = (messageID, text) => send({
  type: 'event',
  data: {
    post_type: 'friend_message', self_id: LEVELUP_BOT, protocol_id: 0,
    sender: { user_id: LEVELUP_FRIEND }, message_id: messageID,
    message: [{ type: 'text', data: { text } }],
  },
})
const levelupReplyText = r => r?.message?.[0]?.data?.text || ''
sendLevelup(1, '等级菜单')
const replied = await waitFor(() => levelupReplies.length > 0)
const reply = levelupReplies[0]
summarize('仅通过同一 IPC 连接响应等级菜单私聊', replied && reply?.self_id === LEVELUP_BOT && reply?.protocol_id === 0 && reply?.user_id === LEVELUP_FRIEND && reply?.message?.[0]?.data?.text?.startsWith('等级菜单\n'))

sendLevelup(2, '立即补挂')
const runStarted = await waitFor(() => pendingLevelupRun)
const run = levelupRuns[0]
summarize('立即补挂使用带请求 ID 的官方 run 并跳过已完成任务', Boolean(runStarted && typeof run?.id === 'string' && run.params.self_id === LEVELUP_FRIEND && run.params.protocol_id === 0 && JSON.stringify(run.params.tasks) === JSON.stringify(['浏览动态'])))
sendLevelup(3, '立即补挂')
sendLevelup(4, '项目开关')
const duplicateBlocked = await waitFor(() => levelupReplies.some(r => levelupReplyText(r).includes('已有补挂正在执行')))
const projectWhileRunning = await waitFor(() => levelupReplies.some(r => levelupReplyText(r).includes('浏览动态-开启')))
const farmDuringRun = await managedFetch(BASE + '/api/state?view=accounts').then(r => r.json())
summarize('后台补挂等待结果期间拒绝重复执行，私聊和农场状态仍可用', duplicateBlocked && projectWhileRunning && levelupRuns.length === 1 && farmDuringRun.accounts?.length === 2 && farmDuringRun.accounts.some(a=>a.protocol_type==='Linux'))
if (pendingLevelupRun) {
  send({ type: 'action_result', id: pendingLevelupRun, ok: true, data: {
    status: 'completed', results: [{ task: '浏览动态', status: 'confirmed', success: true }],
  } })
}
summarize('补挂按官方逐项结果发送完成通知', await waitFor(() => levelupReplies.some(r => levelupReplyText(r).includes('1 项已确认，0 项待确认或失败'))))

await delay(1500)
summarize('启动推送已写入面板', farmAccounts.some(a => String(a.qq) === '10001' && a.code !== 'OLD_CODE'), farmAccounts.find(a => a.qq === '10001')?.code?.slice(0, 24) || '')

await waitForTasksIdle()
const beforeOnline = await managedFetch(`${BASE}/api/state`).then(r => r.json())
const automaticTasksBefore = beforeOnline.tasks.filter(t => t.source === 'automatic' && t.self_id === 10001 && t.protocol_id === 0).length
const postsBeforeOnline = postCount
forcedCode = 'FARM_CODE_AFTER_LOGIN'
frameworkBotOnline = false
setTimeout(() => { frameworkBotOnline = true }, 450)
send({ type: 'event', data: { post_type: 'bot_online', self_id: 10001, protocol_id: 0 } })
send({ type: 'event', data: { post_type: 'bot_online', self_id: 10001, protocol_id: 0 } })
const onlinePushReady = await waitFor(async () => {
  const current = await managedFetch(`${BASE}/api/state`).then(r => r.json())
  const tasks = current.tasks.filter(t => t.source === 'automatic' && t.self_id === 10001 && t.protocol_id === 0)
  return tasks.length === automaticTasksBefore + 1 && tasks.some(t => t.status === 'succeeded' && t.created_at > beforeOnline.now)
})
const afterOnline = await managedFetch(`${BASE}/api/state`).then(r => r.json())
const onlineTasks = afterOnline.tasks.filter(t => t.source === 'automatic' && t.self_id === 10001 && t.protocol_id === 0)
summarize('bot_online 等待框架账号状态刷新后自动推送最新 Code', onlinePushReady && farmAccounts.find(a => a.qq === '10001')?.code === forcedCode && postCount === postsBeforeOnline + 1, `tasks=${onlineTasks.length - automaticTasksBefore}; posts=${postCount - postsBeforeOnline}`)
summarize('重复 bot_online 事件合并为一条自动任务', onlineTasks.length === automaticTasksBefore + 1, `automatic tasks=${onlineTasks.length}`)

const pushAll = await managedFetch(`${BASE}/api/push_all`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then(r => r.json()).catch(() => null)
summarize('同号双协议推送到同一面板只执行一次', pushAll?.ok === true && Array.isArray(pushAll.results) && pushAll.results.length === 1 && pushAll.results[0].protocol_id === 0, `results=${pushAll?.results?.length}`)
summarize('推送结果统计', pushAll?.state?.stats?.todayOk >= 1, JSON.stringify(pushAll?.state?.stats))

const tp = await managedFetch(`${BASE}/api/test_panel`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"panel":0}' }).then(r => r.json()).catch(() => null)
summarize('面板连通性测试（可达）', tp?.ok === true && tp.result.accounts >= 1, tp?.ok ? `${tp.result.ms}ms` : tp?.error)

const remark = await managedFetch(`${BASE}/api/remarks`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"self_id":10001,"remark":"主号"}' }).then(r => r.json()).catch(() => null)
summarize('备注保存并落盘', remark?.ok === true && JSON.parse(readFileSync(join(dataDir, 'remarks.json'), 'utf8'))['10001'] === '主号', '')

const beforeSkip = postCount
const skipPush = await managedFetch(`${BASE}/api/push`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"self_id":10001,"protocol_id":0}' }).then(r => r.json()).catch(() => null)
summarize('Code 未变化时跳过重复推送', skipPush?.ok === true && skipPush.result?.skipped === true && postCount === beforeSkip, `POST ${beforeSkip} → ${postCount}`)

const clamp = await managedFetch(`${BASE}/api/config`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"farm":{"refreshMinutes":1}}' }).then(r => r.json()).catch(() => null)
summarize('定时刷新下限修正为 5 分钟', clamp?.state?.config?.refreshMinutes === 5, `refreshMinutes=${clamp?.state?.config?.refreshMinutes}`)

const cfg2 = await managedFetch(`${BASE}/api/config`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ farm: { panels: [
  { label: 'FARM1', baseUrl: farmURL, accessCode: FARM_ACCESS_CODE },
  { label: 'FARM2', baseUrl: 'http://127.0.0.1:59999', accessCode: 'x' },
], activePanel: 0 } }) }).then(r => r.json()).catch(() => null)
summarize('多面板配置落盘', cfg2?.state?.config?.panels?.length === 2 && cfg2.state.panels[0]?.ok === true && cfg2.state.panels[1]?.ok === false, '')

const bcast = await managedFetch(`${BASE}/api/broadcast`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"self_id":10001,"protocol_id":0}' }).then(r => r.json()).catch(() => null)
summarize('广播推送覆盖全部面板', bcast?.ok === true && bcast.results?.length === 2 && bcast.results.some(r => r.ok) && bcast.results.some(r => !r.ok), `results=${bcast?.results?.length} 成功=${bcast?.results?.filter(r => r.ok).length}`)

const tpBad = await managedFetch(`${BASE}/api/test_panel`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"panel":1}' }).then(r => r.json()).catch(() => null)
summarize('不可达面板返回明确错误', tpBad?.ok === false && Boolean(tpBad.error), tpBad?.error)

const dup = await managedFetch(`${BASE}/api/config`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ farm: { panels: [
  { label: 'A', baseUrl: `${farmURL}/`, accessCode: FARM_ACCESS_CODE },
  { label: 'B', baseUrl: farmURL, accessCode: 'x' },
] } }) }).then(r => r.json()).catch(() => null)
summarize('重复面板地址自动去重', dup?.state?.config?.panels?.length === 1, `panels=${dup?.state?.config?.panels?.length}`)

forcedCode = `FORCE_5XX_${Date.now()}`
failOnce = 1
const retry = await managedFetch(`${BASE}/api/push`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"self_id":10001,"protocol_id":0}' }).then(r => r.json()).catch(() => null)
summarize('面板 5xx 写请求自动重试', retry?.ok === true && failOnce === 0, retry?.ok ? '重试后成功' : retry?.error)
forcedCode = ''

const repairCfg = await managedFetch(`${BASE}/api/config`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"farm":{"autoRepair":true,"repairMinutes":1}}' }).then(r => r.json()).catch(() => null)
summarize('自动巡检配置生效（下限 5 分钟）', repairCfg?.state?.config?.autoRepair === true && repairCfg?.state?.config?.repairMinutes === 5 && repairCfg?.state?.schedule?.nextRepairAt > 0, `repairMinutes=${repairCfg?.state?.config?.repairMinutes}`)

farmAccounts[0].running = false
const repaired = await managedFetch(`${BASE}/api/repair_now`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then(r => r.json()).catch(() => null)
await waitFor(()=>farmAccounts[0]?.running===true)
const stoppedRepairSettled=await waitForTasksIdle()
summarize('自动巡检：补推已停止的账号', stoppedRepairSettled && repaired?.ok === true && repaired.results?.some(r => r.ok) && farmAccounts[0].running === true, `results=${repaired?.results?.length}`)

farmAccounts = farmAccounts.filter(a => String(a.qq) !== '10001')
const restored = await managedFetch(`${BASE}/api/repair_now`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then(r => r.json()).catch(() => null)
await waitFor(()=>farmAccounts.some(a=>String(a.qq)==='10001'))
const missingRepairSettled=await waitForTasksIdle()
summarize('自动巡检：补回被删除的已推送账号', missingRepairSettled && restored?.ok === true && farmAccounts.some(a => String(a.qq) === '10001'), `results=${restored?.results?.length}`)

const hist = await managedFetch(`${BASE}/api/state?h=2`).then(r => r.json()).catch(() => null)
summarize('历史条数限制', Array.isArray(hist?.history) && hist.history.length <= 2, `history=${hist?.history?.length}`)

const exported = await managedFetch(`${BASE}/api/config/export`).then(r => r.json()).catch(() => null)
summarize('配置导出不含访问 Code', Array.isArray(exported?.farm?.panels) && exported.farm.panels.length >= 1 && !('accessCode' in exported.farm.panels[0]), '')

const imported = await managedFetch(`${BASE}/api/config/import`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ farm: { enabled: true, refreshMinutes: 30, panels: [{ label: 'IMP', baseUrl: farmURL }], activePanel: 0 } }) }).then(r => r.json()).catch(() => null)
summarize('配置导入并按地址保留 Code', imported?.ok === true && imported.state.config.panels.length === 1 && imported.state.config.panels[0].hasCode === true, `panels=${imported?.state?.config?.panels?.length}`)

const logs = await managedFetch(`${BASE}/api/logs?limit=50`).then(r => r.json()).catch(() => null)
summarize('/api/logs 返回运行日志', logs?.ok === true && Array.isArray(logs.lines) && logs.lines.length > 0, `lines=${logs?.lines?.length}`)

const page = await managedFetch(`${BASE}/`).then(r => r.text()).catch(() => '')
summarize('管理端页面可访问', page.includes('<html') && page.includes('drawerMask'), `${page.length} 字节`)
if(process.env.QQFARM_UI_NATIVE_HTML){mkdirSync(dirname(process.env.QQFARM_UI_NATIVE_HTML),{recursive:true});writeFileSync(process.env.QQFARM_UI_NATIVE_HTML,page)}

const cleared = await managedFetch(`${BASE}/api/history_clear`, { method: 'POST' }).then(r => r.json()).catch(() => null)
summarize('清空动态流', cleared?.ok === true && cleared.state.history.length === 0, '')

/* ---------- 旧告警配置兼容与失败重试 ---------- */
const hookHits = []
const hookSrv = http.createServer((req, res) => {
  let raw = ''
  req.on('data', c => { raw += c })
  req.on('end', () => {
    try { hookHits.push(JSON.parse(raw)) } catch {}
    res.writeHead(204)
    res.end()
  })
})
await new Promise(r => hookSrv.listen(0, '127.0.0.1', r))
const hookURL = `http://127.0.0.1:${hookSrv.address().port}/hook`

const alertCfg = await managedFetch(`${BASE}/api/config`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ farm: { webhook: hookURL, alertFails: 1 } }) }).then(r => r.json()).catch(() => null)
summarize('旧告警配置忽略且不再返回', alertCfg?.ok === true && !Object.hasOwn(alertCfg.state.config,'webhook') && !Object.hasOwn(alertCfg.state.config,'alertFails'), '')

forcedCode = `RETRY_FAIL_${Date.now()}`
failAll = true
const badPush = await managedFetch(`${BASE}/api/push_all`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then(r => r.json()).catch(() => null)
await delay(1200)
const alertState = await managedFetch(`${BASE}/api/state`).then(r => r.json()).catch(() => null)
summarize('失败任务进入重试队列', Array.isArray(alertState?.retries) && alertState.retries.length >= 1, `retries=${alertState?.retries?.length}`)
summarize('推送失败不再发送 Webhook', hookHits.length === 0, `hits=${hookHits.length}`)

failAll = false
const okPush = await managedFetch(`${BASE}/api/push`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"self_id":10001,"protocol_id":0}' }).then(r => r.json()).catch(() => null)
await delay(1200)
const recovered = await managedFetch(`${BASE}/api/state`).then(r => r.json()).catch(() => null)
summarize('推送恢复成功且无旧告警状态', okPush?.ok === true && !Object.hasOwn(recovered?.panels?.[0]||{},'alert'), '')
summarize('推送恢复不再发送 Webhook', hookHits.length === 0, `hits=${hookHits.length}`)
hookSrv.close()

/* 3.8 task, routing, wizard and persistent history contracts. */
const call=async(path,body)=>managedFetch(BASE+path,{method:body===undefined?'GET':'POST',headers:{'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})}).then(r=>r.json())
const assets=await managedFetch(BASE+'/enhancements.js').then(r=>r.text())
summarize('3.8 管理页面资源已内嵌',assets.includes('queuePush')&&assets.includes('wizardOpen'),'')
const policy={accounts:{'10001:0':{group:'日常',paused:true,targets:[]}},groups:{'日常':[farmURL]}}
const routing=await call('/api/routing',{routing:policy})
summarize('账号分组与协议 0 路由保存',routing.ok===true&&routing.routing.accounts['10001:0'].paused,'')
const probe=await call('/api/setup/probe',{panel:{label:'TEST',baseUrl:farmURL,authMode:'code',accessCode:FARM_ACCESS_CODE}})
summarize('接入向导只读检测账号',probe.ok===true&&probe.result.accounts>=1,'')
const queued=await call('/api/tasks',{ids:['10001:0'],panel_urls:[farmURL]})
const taskDone=await waitFor(async()=>{const v=await call('/api/tasks');return v.tasks?.some(t=>queued.ids?.includes(t.id)&&['succeeded','skipped'].includes(t.status))})
summarize('暂停自动后仍可手动创建并完成任务',queued.ok===true&&taskDone,'')
const filtered=await call('/api/history?account=10001&outcome=success')
summarize('历史支持账号与结果筛选',filtered.total>=1&&filtered.items.every(h=>h.self_id==='10001'&&h.outcome==='success'),'')
const safeHistory=await call('/api/history/export?account=10001')
summarize('历史导出隐藏账号与面板地址',safeHistory.total>=1&&!JSON.stringify(safeHistory).includes(farmURL)&&safeHistory.items.every(h=>h.self_id!=='10001'&&h.message===''),'')
const beforeDaily=(await call('/api/state')).stats.todayOk
await managedFetch(BASE+'/api/history_clear',{method:'POST'})
const afterClear=await call('/api/state')
summarize('清空历史不重置今日累计',afterClear.stats.todayOk===beforeDaily&&afterClear.history.length===0,'')

await waitForTasksIdle()
const compactState=await call('/api/state?view=accounts')
summarize('账号页面只返回任务摘要',!('tasks' in compactState)&&!('history' in compactState)&&!('retries' in compactState)&&Number.isInteger(compactState.task_summary?.total),'')
const explicitTasks=await call('/api/tasks')
summarize('任务详情仍可按需读取',Array.isArray(explicitTasks.tasks)&&explicitTasks.tasks.length===compactState.task_summary.total,'')
const unknownView=await managedFetch(BASE+'/api/state?view=unknown')
summarize('非法页面类型被拒绝',unknownView.status===400,'')

// Re-enter a fresh configuration snapshot with a deliberately slow read-only panel.
await waitForTasksIdle()
await waitFor(async()=>{const s=await call('/api/state');return !s.sources?.panelsRefreshing})
accountReadDelay=900
const beforeSlow=performance.now()
const slowResult=await call('/api/config',{farm:{enabled:true}})
const slowStateMs=Math.round(performance.now()-beforeSlow)
const baseline=process.env.QQFARM_CACHE_BASELINE==='1'
summarize('慢面板不阻塞配置状态响应',baseline?slowStateMs>=800:slowStateMs<500,slowStateMs+'ms')
summarize('慢面板期间账号仍然可读',slowResult.state?.accounts?.some(a=>a.self_id===10001),'')
accountReadDelay=0
await waitFor(async()=>{const s=await call('/api/state');return !s.sources?.panelsRefreshing})
if(process.env.QQFARM_CACHE_METRICS)writeFileSync(process.env.QQFARM_CACHE_METRICS,JSON.stringify({baseline,version:VERSION,simulatedPanelDelayMs:900,configStateResponseMs:slowStateMs,accountsReadable:true},null,2))

if (process.env.QQFARM_UI_LEVELUP_OUTPUT) {
  try {
    const { checkLevelupUI } = await import('./ui-levelup.cjs')
    await checkLevelupUI({ origin: BASE, managedToken: MANAGED_TOKEN, instanceID: INSTANCE_ID, output: process.env.QQFARM_UI_LEVELUP_OUTPUT })
    summarize('真实托管页面等级导航、模板与主题响应式回归', true)
  } catch (error) {
    summarize('真实托管页面等级导航、模板与主题响应式回归', false, error.stack)
  }
}

child.kill('SIGTERM')
farm.close()
await delay(300)

const pass = results.every(Boolean)
console.error(`\n测试结束：${pass ? 'ALL PASS' : 'HAS FAILURES'}（${results.filter(Boolean).length}/${results.length}），IPC 请求 ${actions} 次`)
process.exit(pass ? 0 : 1)
