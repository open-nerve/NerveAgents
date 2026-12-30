import { render } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { vi } from 'vitest'
import type { CenterToWeb, CenterToWebV2, Me } from '@nerveagents/protocol'
import { App } from '../src/app/App.js'
import { createI18n, type Lang } from '../src/i18n/index.js'
import { server } from './server.js'

export const me: Me = { serverVersion: '0.1.0', edgeVersion: '0.1.0' }
export const unauthorized = () =>
  HttpResponse.json({ error: { code: 'unauthorized', message: 'signed out' } }, { status: 401 })

export class BrowserSocket extends EventTarget {
  static instances: BrowserSocket[] = []
  static readonly OPEN = 1
  readonly sent: string[] = []
  readyState = 0
  constructor(readonly url: string) {
    super()
    BrowserSocket.instances.push(this)
    queueMicrotask(() => {
      if (this.readyState !== 0) return
      this.readyState = 1
      this.dispatchEvent(new Event('open'))
    })
  }
  send(message: string) {
    this.sent.push(message)
  }
  push(message: CenterToWeb | CenterToWebV2) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }))
  }
  close(code = 1000) {
    this.readyState = 3
    this.dispatchEvent(new CloseEvent('close', { code }))
  }
}

export function sockets() {
  BrowserSocket.instances = []
  vi.stubGlobal('WebSocket', BrowserSocket)
  return BrowserSocket.instances
}

export async function openPage(path = '/machines', lang: Lang = 'zh', base = '/') {
  history.replaceState(null, '', base + path.slice(1))
  document.querySelectorAll('base').forEach((element) => element.remove())
  const tag = document.createElement('base')
  tag.href = base
  document.head.append(tag)
  const i18n = await createI18n(lang)
  return { i18n, ...render(<App i18n={i18n} />) }
}

export function signedIn() {
  const connections = sockets()
  server.use(http.get('*/api/me', () => HttpResponse.json(me)))
  return connections
}
