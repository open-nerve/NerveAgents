import '@testing-library/jest-dom/vitest'
import { cleanup, configure } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, vi } from 'vitest'
import { server } from './test/server.js'

// 默认诊断包含整个页面，里面可能正在显示一次性码或输入内容。
configure({
  getElementError: () =>
    Object.assign(new Error('the page did not contain the expected element'), {
      name: 'TestingLibraryElementError',
    }),
})

beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterEach(() => {
  cleanup()
  server.resetHandlers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  localStorage.clear()
  history.replaceState(null, '', '/')
  document.querySelectorAll('base').forEach((tag) => tag.remove())
})
afterAll(() => server.close())

// jsdom 没有浏览器的模态层。焦点和 Escape 在真浏览器另验。
if (!HTMLDialogElement.prototype.showModal) {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true
  }
  HTMLDialogElement.prototype.close = function () {
    this.open = false
  }
}
