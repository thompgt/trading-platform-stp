import { describe, it, expect } from 'vitest'
import http from 'node:http'
import net from 'node:net'

describe('test-run network guard', () => {
  it('refuses a fetch to an external host before any packet leaves', async () => {
    await expect(fetch('https://example.com/')).rejects.toThrow()
    try {
      await fetch('https://example.com/')
    } catch (err) {
      expect(String(err.cause?.message ?? err.message)).toMatch(/only talk to this machine/)
    }
  })

  it('refuses a raw socket to an external host', () => {
    expect(() => net.connect(443, 'example.com')).toThrow(/only talk to this machine/)
  })

  it('still allows loopback connections', async () => {
    const server = http.createServer((_req, res) => res.end('ok'))
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()
    try {
      const res = await fetch(`http://127.0.0.1:${port}/`)
      expect(await res.text()).toBe('ok')
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })
})
