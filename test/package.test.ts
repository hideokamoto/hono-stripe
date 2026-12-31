import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8')) as {
  engines?: { node?: unknown }
}

describe('package.json engines', () => {
  it('declares an engines.node constraint', () => {
    expect(pkg.engines).toBeDefined()
    expect(typeof pkg.engines?.node).toBe('string')
  })

  it('supports only Node.js release lines that are not end-of-life', () => {
    expect(pkg.engines?.node).toBe('^22.0.0 || ^24.0.0 || >=26.0.0')
  })
})
