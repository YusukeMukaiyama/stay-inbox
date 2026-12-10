import { test, expect } from '@playwright/test'
for (const width of [390, 1280]) {
  test(`public privacy and service information at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 })
    for (const path of ['/about', '/privacy']) {
      await page.goto(path)
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
      await expect(page.getByRole('link', { name: 'アプリを開く', exact: true })).toBeVisible()
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
      // Evidence for the OAuth review: kept with the test results, or in PUBLIC_INFO_SCREENSHOT_DIR when set.
      const name = `${path.slice(1)}-${width}.png`
      await page.screenshot({
        path: process.env.PUBLIC_INFO_SCREENSHOT_DIR
          ? `${process.env.PUBLIC_INFO_SCREENSHOT_DIR}/${name}`
          : testInfo.outputPath(name),
        fullPage: true,
      })
    }
  })
}
