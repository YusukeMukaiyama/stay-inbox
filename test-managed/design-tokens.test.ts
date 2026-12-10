import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { URL } from 'node:url'
import { PALETTE } from '../src/managed/design-tokens'
describe('design tokens', () => {
  it('keeps the app palette equal to the tokens the LINE cards and menu use', () => {
    const css = readFileSync(new URL('../src/managed/browser/app.css', import.meta.url), 'utf8')
    const root = css.slice(css.indexOf(':root{'), css.indexOf('}', css.indexOf(':root{')))
    for (const [name, value] of Object.entries(PALETTE))
      expect(root).toContain(`--${name.replace(/[A-Z]/g, c => '-' + c.toLowerCase())}:${value.toLowerCase()};`)
  })
})
