// Synthetic local preview only. No server, LINE API, mailbox or production credentials.
// Run build-line-menu.ts first to regenerate the HTML and Flex JSON from notificationCard.
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { chromium } from '@playwright/test'
import { cardTexts, FlexNotification } from '../../src/managed/line-presentation'

const output = resolve(process.argv[2] || 'assets/line')
const html = await readFile('assets/line/notification-preview.html', 'utf8')
const cards = (JSON.parse(await readFile('assets/line/notification-examples.json', 'utf8')) as unknown[]).map(c =>
  FlexNotification.parse(c),
)
await mkdir(output, { recursive: true })
const browser = await chromium.launch()
const checks: { width: number; cards: number; horizontalOverflow: boolean }[] = []
try {
  const page = await browser.newPage({ deviceScaleFactor: 2 })
  // Any accidental external assets are blocked. All content comes from the synthetic local HTML.
  await page.route('**/*', route => route.abort())
  await page.setContent(html)
  for (const width of [320, 390, 430]) {
    await page.setViewportSize({ width, height: 900 })
    for (let i = 0; i < cards.length; i++) {
      const actual = await page.locator('article').nth(i).innerText()
      for (const text of [...cardTexts(cards[i].contents.header), ...cardTexts(cards[i].contents.body)]) {
        if (!actual.includes(text)) throw Error(`preview_text_missing:${width}:${i}`)
      }
    }
    const overflow = await page.evaluate<boolean>('document.documentElement.scrollWidth > window.innerWidth')
    checks.push({ width, cards: cards.length, horizontalOverflow: overflow })
    if (overflow) throw Error(`preview_horizontal_overflow:${width}`)
  }
  await page.setViewportSize({ width: 1020, height: 900 })
  await page.screenshot({ path: resolve(output, 'notification-preview.png'), fullPage: true })
  for (const [i, name] of ['faq', 'reference', 'pending', 'partial', 'missing-faq', 'urgent', 'japanese'].entries()) {
    await page
      .locator('article')
      .nth(i)
      .screenshot({ path: resolve(output, `line-card-${name}.png`) })
  }
  await writeFile(resolve(output, 'line-card-layout-checks.json'), JSON.stringify(checks, null, 2) + '\n')
  console.log(JSON.stringify({ synthetic: true, externalRequests: 0, checks }))
} finally {
  await browser.close()
}
