import { afterEach, expect, it, vi } from 'vitest'
import { apiUrl, basePath, wsUrl } from './base.js'

// 异源 base 仍在文档里时 jsdom 不能重置历史。
afterEach(() => document.querySelector('base')?.remove())

function deploy(path: string) {
  const base = document.createElement('base')
  base.href = path
  document.head.prepend(base)
}

it('uses the root even on a deep route when no base was injected', () => {
  history.replaceState(null, '', '/sessions/s1')
  expect(basePath()).toBe('/')
  expect(apiUrl('/me').href).toBe(location.origin + '/api/me')
  expect(wsUrl()).toBe('ws://' + location.host + '/api/ws')
})

it.each(['/', '/lab/', '/office/lab/'])('uses the same deployment %s for every URL', (path) => {
  history.replaceState(null, '', path + 'projects/p')
  deploy(path)
  expect(basePath()).toBe(path.slice(0, -1) || '/')
  expect(apiUrl('/sessions/s1/records?before=12').href).toBe(
    location.origin + path + 'api/sessions/s1/records?before=12',
  )
  expect(wsUrl()).toBe('ws://' + location.host + path + 'api/ws')
})

it('keeps HTTPS and the port for secure sockets', () => {
  const url = new URL('https://center.example:9443/lab/')
  deploy(url.href)
  vi.stubGlobal('location', url)
  expect(wsUrl()).toBe('wss://center.example:9443/lab/api/ws')
  expect(wsUrl(2)).toBe('wss://center.example:9443/lab/api/ws?view=2')
})

it('refuses a base pointing at a different origin', () => {
  deploy('https://another.example/lab/')
  expect(() => apiUrl('/me')).toThrow()
  expect(wsUrl).toThrow()
})

it.each([
  'me',
  '//another.example',
  '/\\another.example',
  'https://another.example',
  '/../logout',
  '/%2e%2e/logout',
  '/me#fragment',
])('refuses a path outside the API: %s', (path) => {
  deploy('/lab/')
  expect(() => apiUrl(path)).toThrow()
})
