import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, test } from 'vitest'

// The Rune web page's check for a software WebGPU adapter (issue #2359), taken out of
// apps/rune/crates/web/index.html between its markers and run against fake `navigator.gpu`s.
const html = readFileSync(
  fileURLToPath(new URL('../../apps/rune/crates/web/index.html', import.meta.url)),
  'utf8'
)
const source = html.match(/\/\/ BEGIN softwareWebGpu\n([\s\S]*?)\/\/ END softwareWebGpu/)?.[1]
if (!source) throw new Error('softwareWebGpu markers missing from index.html')
const softwareWebGpu = new Function(`${source}\nreturn softwareWebGpu`)() as (
  gpu: unknown,
  waitMs: number
) => Promise<boolean>

const gpuAnswering = (adapter: unknown) => ({ requestAdapter: () => Promise.resolve(adapter) })

describe('Rune web software WebGPU check', () => {
  test('a fallback adapter keeps the page on the CPU', async () => {
    expect(await softwareWebGpu(gpuAnswering({ info: { isFallbackAdapter: true } }), 100)).toBe(
      true
    )
    // Older browsers put the flag on the adapter itself.
    expect(await softwareWebGpu(gpuAnswering({ isFallbackAdapter: true }), 100)).toBe(true)
  })

  test('a hardware adapter keeps Rune on its GPU path', async () => {
    expect(
      await softwareWebGpu(
        gpuAnswering({ info: { isFallbackAdapter: false, vendor: 'nvidia' } }),
        100
      )
    ).toBe(false)
    expect(await softwareWebGpu(gpuAnswering({ info: {} }), 100)).toBe(false)
  })

  test('no WebGPU, no adapter, an error or no answer change nothing', async () => {
    expect(await softwareWebGpu(undefined, 100)).toBe(false)
    expect(await softwareWebGpu({}, 100)).toBe(false)
    expect(await softwareWebGpu(gpuAnswering(null), 100)).toBe(false)
    expect(
      await softwareWebGpu({ requestAdapter: () => Promise.reject(new Error('blocked')) }, 100)
    ).toBe(false)
    const started = Date.now()
    expect(await softwareWebGpu({ requestAdapter: () => new Promise(() => {}) }, 50)).toBe(false)
    expect(Date.now() - started).toBeLessThan(1000)
  })
})
