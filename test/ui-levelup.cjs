const assert = require('node:assert/strict')
const { mkdirSync } = require('node:fs')
const { createServer, request } = require('node:http')
const { join } = require('node:path')
const { chromium } = require('playwright')

async function checkLevelupUI({ origin, managedToken, instanceID, output }) {
  const root = `/api/v1/plugins/managed/${instanceID}/web/`
  const errors = []
  const levelCalls = []
  mkdirSync(output, { recursive: true })
  // Forward every request in a redirect chain through the managed instance proxy.
  const proxy = createServer((incoming, outgoing) => {
    const url = new URL(incoming.url, origin)
    if (!url.pathname.startsWith(root)) {
      outgoing.writeHead(404).end()
      return
    }
    if (url.pathname.startsWith(root + 'levelup/api/')) levelCalls.push(url.pathname)
    const target = new URL(origin)
    target.pathname = '/' + url.pathname.slice(root.length)
    target.search = url.search
    const upstream = request(target, {
      method: incoming.method,
      headers: { ...incoming.headers, 'x-mengka-managed-token': managedToken },
    }, response => {
      outgoing.writeHead(response.statusCode, response.headers)
      response.pipe(outgoing)
    })
    upstream.on('error', () => {
      if (!outgoing.headersSent) outgoing.writeHead(502)
      outgoing.end()
    })
    incoming.pipe(upstream)
  })
  await new Promise((resolve, reject) => {
    proxy.once('error', reject)
    proxy.listen(0, '127.0.0.1', resolve)
  })
  const farmURL = `http://127.0.0.1:${proxy.address().port}` + root
  const levelURL = farmURL + 'levelup/'
  let browser
  try {
    browser = await chromium.launch({ channel: process.env.QQFARM_BROWSER_CHANNEL || 'msedge', headless: true })
    for (const { width, theme } of [
      { width: 1440, theme: 'light' },
      { width: 768, theme: 'light' },
      { width: 390, theme: 'dark' },
      { width: 320, theme: 'light' },
    ]) {
      const context = await browser.newContext({ viewport: { width, height: 800 }, reducedMotion: 'reduce', colorScheme: theme })
      try {
        levelCalls.length = 0
        const page = await context.newPage()
        page.on('pageerror', error => errors.push(`${width}: ${error.message}`))
        page.setDefaultTimeout(8000)
        const denied = await page.request.get(`${origin}/levelup/`)
        assert.equal(denied.status(), 403)
        await page.goto(farmURL)
        const entry = page.getByRole('tab', { name: '等级加速' })
        const pageID = await page.evaluate(() => window.testPageID = Math.random())
        await entry.waitFor()
        assert.equal(await page.locator('#tab-accounts').getAttribute('aria-selected'), 'true')
        assert.equal(await page.locator('#tabs').getByRole('tab').count(), 5)
        assert.deepEqual(levelCalls, [], 'farm-only view must not fetch level data')
        const navContent = await page.locator('#farmNav').evaluate(nav => {
          const tabs = Array.from(nav.querySelectorAll('[role="tab"]'))
          return {
            containsFreshness: nav.contains(document.getElementById('freshness')),
            tabWidths: tabs.map(tab => tab.getBoundingClientRect().width),
            horizontalOverflow: nav.scrollWidth > nav.clientWidth,
          }
        })
        assert.equal(navContent.containsFreshness, false)
        assert.equal(navContent.horizontalOverflow, false, `farm navigation at ${width}px`)
        assert(navContent.tabWidths.every(tabWidth => tabWidth >= 44), `farm touch targets at ${width}px`)
        await page.locator('#tab-accounts').focus()
        await page.keyboard.press(width >= 1024 ? 'ArrowDown' : 'ArrowRight')
        assert.equal(await page.locator('#tab-panels').getAttribute('aria-selected'), 'true')
        await page.keyboard.press('Home')
        assert.equal(await page.locator('#tab-accounts').getAttribute('aria-selected'), 'true')
        const entryBox = await entry.boundingBox()
        assert(entryBox.height >= 42 && entryBox.x + entryBox.width <= width, `farm navigation at ${width}px`)
        if (width === 390 || width === 1440) await page.screenshot({ path: join(output, `farm-${width}.png`) })

        await entry.click()
        assert.equal(page.url(), farmURL)
        assert.equal(await page.evaluate(() => window.testPageID), pageID)
        assert.equal(await entry.getAttribute('aria-selected'), 'true')
        const bot = page.getByRole('tab', { name: '机器人配置' })
        await bot.waitFor()
        await page.waitForFunction(() => document.getElementById('botPID').value === '0')
        assert.equal(await page.locator('#padPID').inputValue(), '0')
        assert.equal(await page.locator('#saveConfig').isDisabled(), true)
        assert.equal(await page.locator('#flowCount').textContent(), '0')
        assert.equal(await page.locator('html').getAttribute('data-theme'), theme)
        await bot.focus()
        await page.keyboard.press('ArrowRight')
        assert.equal(await page.locator('#policyTab').getAttribute('aria-selected'), 'true')
        await page.keyboard.press('End')
        assert.equal(await page.locator('#repliesTab').getAttribute('aria-selected'), 'true')
        assert.equal(await page.getByRole('tabpanel', { name: '指令模板' }).count(), 1)

        const template = page.locator('#replySource')
        await page.waitForFunction(() => !document.getElementById('replySource').disabled)
        const original = await template.inputValue()
        assert(original.length > 0)
        const draft = original + '\n界面回归测试'
        await template.fill(draft)
        assert.match(await page.locator('#replyPreview').textContent(), /界面回归测试/)
        assert.equal(await entry.getAttribute('aria-description'), '有未保存修改')
        await page.locator('#tab-accounts').click()
        assert.equal(await page.locator('#panel-levelup').isVisible(), false)
        if (width >= 1024) await page.locator('#accounts .who[data-self="10001"]').click()
        else await page.locator('#accountCards .acc-head[data-self="10001"] .nick').click()
        await page.locator('#dwLevelupProjects').click()
        assert.equal(await page.locator('#projectsTab').getAttribute('aria-selected'), 'true')
        assert.equal(await page.locator('#projectAccount').inputValue(), '10001:0')
        assert.equal(await page.locator('#botQQ').inputValue(), '10000001')
        assert.equal(await page.locator('#linkedFarmQQ').textContent(), '10001')
        await page.locator('#returnFarmAccount').click()
        assert.equal(await page.locator('#tab-accounts').getAttribute('aria-selected'), 'true')
        assert.equal(await page.locator('#drawer').getAttribute('aria-hidden'), 'false')
        assert.equal(await page.locator('#dwQQ').textContent(), '10001')
        await page.locator('#dwLevelupProjects').click()
        if (width === 1440) {
          const account = page.locator('#projectAccount')
          const sync = page.locator('#syncProjects')
          await account.selectOption('10001:3')
          const refreshing = page.waitForResponse(levelURL + 'api/status')
          await page.locator('#btnReload').click()
          await refreshing
          assert.equal(await account.inputValue(), '10001:3', 'refresh preserves the chosen Pad instance')

          const catalogURL = levelURL + 'api/project-catalog'
          let releaseResponse
          const held = new Promise(resolve => { releaseResponse = resolve })
          await page.route(catalogURL, async route => {
            const response = await route.fetch()
            await held
            await route.fulfill({ response })
          }, { times: 1 })
          try {
            const requestStarted = page.waitForRequest(catalogURL)
            await sync.click()
            assert.deepEqual((await requestStarted).postDataJSON(), { qq: 10001, protocol_id: 3 })
            await account.selectOption('20000002:0')
          } finally {
            releaseResponse()
          }
          await page.waitForFunction(() => !document.getElementById('syncProjects').disabled)
          assert.equal(await page.locator('#projectRows .project-row').count(), 0, 'old response does not update a different account')
          await account.selectOption('10001:0')
          await sync.click()
          const rows = page.locator('#projectRows .project-row:visible')
          await rows.first().waitFor()
          assert.equal(await rows.count(), 2)
          const search = page.locator('#projectSearch')
          await search.fill('浏览动态')
          assert.equal(await rows.count(), 1)
          assert.equal(await rows.locator('[data-field="name"]').inputValue(), '浏览动态')
          await rows.locator('[data-field="alias"]').fill('日常浏览')
          await search.fill('日常浏览')
          assert.equal(await rows.count(), 1)
          await search.fill('不存在的项目')
          assert.equal(await rows.count(), 0)
          assert.equal(await page.locator('#projectResults').textContent(), '未找到匹配的项目。')
          await search.clear()
          assert.equal(await rows.count(), 2)
          await page.evaluate(() => window.scrollTo(0, 0))
          await page.screenshot({ path: join(output, 'projects-1440.png') })
        }
        await page.locator('#repliesTab').click()
        assert.equal(await template.inputValue(), draft)
        assert.equal(await page.locator('#saveState').textContent(), '有未保存修改')

        assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `level layout at ${width}px`)
        const save = page.locator('#saveConfig')
        if (width <= 640) {
          const navigation = await page.locator('#farmNav').boundingBox()
          const savebar = await page.locator('#savebar').boundingBox()
          assert(savebar && navigation && savebar.y + savebar.height <= navigation.y,
            `level save bar above farm navigation at ${width}px`)
          assert.equal(await page.locator('#savebar').evaluate(el => getComputedStyle(el).position), 'fixed')
        }
        const saveBox = await save.boundingBox()
        assert(saveBox && saveBox.y >= 0 && saveBox.y + saveBox.height <= 800, `save action reachable at ${width}px`)
        const saveObstruction = await save.evaluate(button => {
          const { x, y, width, height } = button.getBoundingClientRect()
          const hit = document.elementFromPoint(x + width / 2, y + height / 2)
          return button.contains(hit) ? null : hit?.outerHTML.slice(0, 200) || 'outside viewport'
        })
        if (saveObstruction) await page.screenshot({ path: join(output, `save-obstructed-${width}.png`) })
        assert.equal(saveObstruction, null, `save action unobstructed at ${width}px`)
        if (width === 390 || width === 1440) {
          await page.evaluate(() => window.scrollTo(0, 0))
          await page.screenshot({ path: join(output, `levelup-${width}.png`) })
        }
        if (width === 320) {
          const saving = page.waitForResponse(response => response.url() === levelURL + 'api/config' && response.request().method() === 'POST')
          await save.click()
          const response = await saving
          const data = await response.json()
          assert.equal(data.config?.bot_protocol_id, 0, data.message)
          assert(Object.values(data.config.reply_templates).includes(draft))
          await page.waitForFunction(() => document.getElementById('saveState').textContent === '已同步配置')
        } else {
          await page.locator('#resetConfig').click()
          await page.waitForFunction(expected => document.getElementById('replySource').value === expected && document.getElementById('saveConfig').disabled, original)
          assert.equal(await template.inputValue(), original)
        }
        assert.equal(await save.isDisabled(), true)
        assert.equal(await entry.getAttribute('aria-description'), null)
        if (width === 1440 || width === 390) {
          const { checkManagementUI } = require('./ui-management.cjs')
          await checkManagementUI(page, {farmURL, levelURL, output, width})
        }
        if (width === 390) {
          await page.locator('#btnTheme').click()
          assert.equal(await page.locator('html').getAttribute('data-theme'), 'light')
        }
        await page.locator('#tab-accounts').click()
        assert.equal(page.url(), farmURL)
        assert.equal(await page.evaluate(() => window.testPageID), pageID)
        await entry.waitFor()
        assert.equal(await page.locator('html').getAttribute('data-theme'), width === 390 ? 'light' : theme)
        if (width === 1440) {
          for (const legacyURL of [farmURL + 'levelup', levelURL, levelURL + 'index.html']) {
            await page.locator('#tab-accounts').click()
            const landing = await page.goto(legacyURL)
            await page.waitForFunction(() => document.body.dataset.tab === 'levelup').catch(error => {
              throw new Error(`Legacy URL ${legacyURL} landed at ${page.url()} (${landing?.status()}), with ${levelCalls.length} level requests and page errors: ${errors.join(', ')}`, { cause: error })
            })
            assert.equal(page.url(), farmURL)
          }
        }
      } finally {
        await context.close()
      }
    }
    assert.deepEqual(errors, [])
  } finally {
    await browser?.close()
    await new Promise(resolve => proxy.close(resolve))
  }
}

module.exports = { checkLevelupUI }
