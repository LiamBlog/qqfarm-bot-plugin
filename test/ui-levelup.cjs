const assert = require('node:assert/strict')
const { mkdirSync } = require('node:fs')
const { join } = require('node:path')
const { chromium } = require('playwright')

async function checkLevelupUI({ origin, managedToken, instanceID, output }) {
  const root = `/api/v1/plugins/managed/${instanceID}/web/`
  const farmURL = origin + root
  const levelURL = farmURL + 'levelup/'
  const errors = []
  mkdirSync(output, { recursive: true })
  const browser = await chromium.launch({ channel: process.env.QQFARM_BROWSER_CHANNEL || 'msedge', headless: true })
  try {
    for (const { width, theme } of [
      { width: 1440, theme: 'light' },
      { width: 768, theme: 'light' },
      { width: 390, theme: 'dark' },
      { width: 320, theme: 'light' },
    ]) {
      const context = await browser.newContext({ viewport: { width, height: 800 }, reducedMotion: 'reduce', colorScheme: theme })
      try {
        // Model the framework proxy while serving real pages and API responses from the IPC host.
        await context.route(origin + '/**', async route => {
          const url = new URL(route.request().url())
          if (!url.pathname.startsWith(root)) return route.continue()
          const pluginURL = origin + '/' + url.pathname.slice(root.length) + url.search
          const response = await route.fetch({
            url: pluginURL,
            headers: { ...route.request().headers(), 'x-mengka-managed-token': managedToken },
          })
          await route.fulfill({ response })
        })
        const page = await context.newPage()
        page.on('pageerror', error => errors.push(`${width}: ${error.message}`))
        page.setDefaultTimeout(8000)
        const denied = await page.request.get(`${origin}/levelup/`)
        assert.equal(denied.status(), 403)
        await page.goto(farmURL)
        const entry = page.getByRole('link', { name: 'QQ 等级机器人' })
        await entry.waitFor()
        assert.equal(await page.locator('#tab-accounts').getAttribute('aria-selected'), 'true')
        assert.equal(await page.locator('#tabs').getByRole('tab').count(), 4)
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
        await page.waitForURL(levelURL)
        const bot = page.getByRole('tab', { name: '机器人配置' })
        await bot.waitFor()
        await page.waitForFunction(() => document.getElementById('botPID').value === '0')
        assert.equal(await page.locator('#padPID').inputValue(), '0')
        assert.equal(await page.locator('html').getAttribute('data-theme'), theme)
        assert.equal(await page.locator('#levelTabs').getAttribute('aria-orientation'), width >= 1024 ? 'vertical' : 'horizontal')
        await bot.focus()
        await page.keyboard.press(width >= 1024 ? 'ArrowDown' : 'ArrowRight')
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
        await page.locator('#projectsTab').click()
        await page.locator('#repliesTab').click()
        assert.equal(await template.inputValue(), draft)
        assert.equal(await page.locator('#saveState').textContent(), '有未保存修改')

        assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `level layout at ${width}px`)
        const save = page.locator('#saveConfig')
        const saveBox = await save.boundingBox()
        assert(saveBox.y >= 0 && saveBox.y + saveBox.height <= 800, `save action reachable at ${width}px`)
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
          assert.equal(await template.inputValue(), original)
        }
        if (width === 390) {
          await page.locator('#levelTheme').click()
          assert.equal(await page.locator('html').getAttribute('data-theme'), 'light')
        }
        await page.getByRole('link', { name: '农场桥接助手' }).click()
        await page.waitForURL(farmURL)
        await entry.waitFor()
        assert.equal(await page.locator('html').getAttribute('data-theme'), width === 390 ? 'light' : theme)
      } finally {
        await context.close()
      }
    }
    assert.deepEqual(errors, [])
  } finally {
    await browser.close()
  }
}

module.exports = { checkLevelupUI }
