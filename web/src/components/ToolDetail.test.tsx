import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { it, expect, vi } from 'vitest'
import type { ToolDetail as Detail } from '@nerveagents/protocol'
import { createI18n } from '../i18n/index.js'
import { ToolDetail } from './ToolDetail.js'
import type { Pane } from '../session/useToolDetail.js'

const detail: Detail = {
  source: 'history',
  capturedAt: '2026-12-30T01:02:03.000Z',
  nativeCoverage: 'partial',
  truncated: true,
  exitCode: 0,
  durationMs: 50,
  blocks: [
    { kind: 'command', state: 'present', text: 'test' },
    {
      kind: 'output',
      state: 'present',
      text: '<img src="https://media.invalid/">\u001b[31m\u202e',
    },
    { kind: 'output', state: 'omitted' },
    { kind: 'output', state: 'present', text: 'tail' },
    { kind: 'result', state: 'empty' },
    { kind: 'change', state: 'present', text: 'M file\n+same' },
    { kind: 'arguments', state: 'not_supported' },
    { kind: 'error', state: 'missing' },
  ],
}
async function show(pane: Pane, language: 'zh' | 'en' = 'zh') {
  const i18n = await createI18n(language)
  const refresh = vi.fn()
  const tree = (value: Pane) => (
    <I18nextProvider i18n={i18n}>
      <ToolDetail pane={value} refresh={refresh} />
    </I18nextProvider>
  )
  const view = render(tree(pane))
  return {
    refresh,
    container: view.container,
    update: (next: Pane) => view.rerender(tree(next)),
  }
}
it('仅按普通文本展示当前调用，区分原生缺口、展示裁剪、空白和不支持，复制也保留说明', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
  const { container } = await show({ detail })
  expect(screen.getByRole('region', { name: '工具调用详情' })).toBeVisible()
  expect(container.querySelector('img,a,iframe,script')).toBeNull()
  expect(container.querySelector('time')).toHaveAttribute('datetime', detail.capturedAt)
  const body = container.textContent!
  for (const fragment of [
    '原生历史',
    '原始记录不完整',
    '本次展示已截断',
    '此处已省略',
    '退出码 0',
    '用时 50 毫秒',
    '内容为空',
    '此工具未提供',
    '原始记录缺少此项',
    'A 新增',
    'D 删除',
    'M 修改',
    'M file',
    '\\u001b',
    '\\u202e',
  ])
    expect(body).toContain(fragment)
  expect(body).not.toContain('\u001b')
  expect(body.indexOf('test')).toBeLessThan(body.indexOf('<img'))
  fireEvent.click(screen.getByRole('button', { name: '复制详情' }))
  await waitFor(() => expect(writeText).toHaveBeenCalledOnce())
  const copy: string = writeText.mock.calls[0]![0]
  expect(copy).toContain('此处已省略')
  expect(copy).toContain('tail')
  expect(copy).toContain('\\u001b')
  expect(copy).not.toContain('复制详情')
})
it('只有运行输入时明确暂未收到输出，结束后主动查看，不自动读历史', async () => {
  const current: Detail = {
    ...detail,
    truncated: false,
    source: 'runtime',
    nativeCoverage: 'unknown',
    blocks: [{ kind: 'command', state: 'present', text: 'read' }],
  }
  const { refresh, update } = await show({ detail: current })
  expect(screen.getByText('暂未收到输出')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: '刷新' }))
  expect(refresh).toHaveBeenCalledOnce()
  update({ detail: current, finished: true })
  expect(screen.getByText(/执行已结束/)).toBeVisible()
  expect(refresh).toHaveBeenCalledOnce()
  fireEvent.click(screen.getByRole('button', { name: '查看结果' }))
  expect(refresh).toHaveBeenCalledTimes(2)
  expect(screen.queryByRole('button', { name: '关闭' })).toBeNull()
})
it('刷新时保留键盘焦点，不重复请求，读屏能听到完成或失败', async () => {
  const { refresh, update } = await show({ detail })
  const button = screen.getByRole('button', { name: '刷新' })
  button.focus()
  fireEvent.click(button)
  update({ loading: true })
  expect(button).toHaveFocus()
  expect(button).toHaveAttribute('aria-disabled', 'true')
  expect(button).toHaveAccessibleDescription('正在读取详情…')
  fireEvent.click(button)
  expect(refresh).toHaveBeenCalledOnce()
  update({ detail })
  expect(button).toHaveFocus()
  expect(screen.getByText('详情已更新')).toHaveAttribute('role', 'status')
  expect(button).toHaveAccessibleDescription('详情已更新')
  update({ loading: true })
  update({ reason: 'timeout' })
  expect(screen.getByRole('button', { name: '重试' })).toHaveFocus()
  expect(button).toHaveAccessibleDescription(/超时/)
  update({ loading: true })
  update({ reason: 'ambiguous' })
  expect(screen.getByText('无法确认详情属于本次调用。')).toHaveFocus()
})
it('renders English labels and text safely without disclosing a call identifier', async () => {
  const { container } = await show({ detail }, 'en')
  expect(screen.getByRole('region', { name: 'Tool details' })).toBeVisible()
  expect(screen.getByRole('button', { name: 'Copy details' })).toBeVisible()
  for (const word of [
    'Native history',
    'Exit code 0',
    'A added',
    'Omitted',
    'D deleted',
    'M modified',
  ])
    expect(container.textContent).toContain(word)
})
it.each<[NonNullable<Pane['reason']>, string, boolean]>([
  ['overview_only', '只有概览', false],
  ['syncing', '等待调用记录同步', false],
  ['reader_not_ready', '尚未准备好', false],
  ['unsupported', '当前阶段不支持', false],
  ['offline', '离线', false],
  ['upgrade_required', '升级', false],
  ['busy', '繁忙', true],
  ['timeout', '超时', true],
  ['unavailable', '本次读取失败', true],
  ['not_found', '未找到', true],
  ['deleted', '已不存在', false],
  ['ambiguous', '无法确认', false],
  ['cancelled', '已取消', true],
  ['stale', '已变化', true],
])('失败说明与重试方式对应 %s', async (reason, text, again) => {
  const { container } = await show({ reason })
  expect(container.textContent).toContain(text)
  expect(!!screen.queryByRole('button', { name: '重试' })).toBe(again)
  if (reason !== 'deleted') expect(container.textContent).not.toContain('已不存在')
})

it('执行已结束但原生记录还在同步时不给无效按钮', async () => {
  await show({ finished: true, reason: 'syncing' })
  expect(screen.queryByRole('button', { name: '重试' })).toBeNull()
  expect(screen.queryByRole('button', { name: '查看结果' })).toBeNull()
})

it('未收到的参数和输出分开说明，复制不可用时只让用户选择已展示内容', async () => {
  vi.stubGlobal('navigator', { ...navigator, clipboard: undefined })
  const current: Detail = {
    ...detail,
    source: 'runtime',
    nativeCoverage: 'partial',
    truncated: false,
    blocks: [
      { kind: 'arguments', state: 'not_received' },
      { kind: 'output', state: 'not_received' },
    ],
  }
  await show({ detail: current })
  expect(screen.getByText('暂未收到参数')).toBeVisible()
  expect(screen.getByText('暂未收到输出')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: '复制详情' }))
  const copy = (await screen.findByRole('textbox', { name: '复制详情' })) as HTMLTextAreaElement
  expect(copy.value).toContain('暂未收到参数')
  expect(copy.value).not.toContain('tail')
})
