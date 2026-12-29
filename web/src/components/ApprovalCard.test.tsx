import { render, fireEvent, screen, within } from '@testing-library/react'
import type { ApprovalBody } from '@nerveagents/protocol'
import { I18nextProvider } from 'react-i18next'
import { expect, it, vi } from 'vitest'
import { createI18n } from '../i18n/index.js'
import { ApprovalCard } from './ApprovalCard.js'

const approval: ApprovalBody = {
  approvalId: 'call/2',
  title: 'Plan',
  toolKind: 'edit',
  detail: { command: 'check' },
  options: [
    { kind: 'allow_once', optionId: 'a1', label: 'Yes' },
    { kind: 'allow_always', optionId: 'a2', label: 'Allow in this project' },
    { kind: 'reject_once', optionId: 'r1', label: 'No' },
    { kind: 'reject_always', optionId: 'r2', label: 'Never' },
  ],
  state: { status: 'pending' },
}

async function show(overrides: Partial<ApprovalBody> = {}, lang: 'zh' | 'en' = 'zh') {
  const i18n = await createI18n(lang)
  const onAnswer = vi.fn()
  const tree = (body: ApprovalBody, disabled = false, waiting = false) => (
    <I18nextProvider i18n={i18n}>
      <ApprovalCard body={body} disabled={disabled} waiting={waiting} onAnswer={onAnswer} />
    </I18nextProvider>
  )
  const { container, rerender } = render(tree({ ...approval, ...overrides }))
  return { container, onAnswer, rerender, tree }
}

it('shows the exact prompt, missing file contents, notes and additional arguments before decisions', async () => {
  const { container } = await show({
    detail: {
      command: 'check -a',
      cwd: '/work/app',
      paths: ['/other/path', '/also/touched'],
      notes: ['Request access', 'Read a second directory'],
      otherInput: '{"site":"https://example.test/work"}',
      diffs: [
        { path: 'old.ts', oldText: 'original', newText: '', deleted: true },
        { path: 'changed.ts', oldText: 'before change', newText: 'after change' },
        { path: 'new.ts', oldText: null, newText: 'new file' },
      ],
    },
  })
  for (const text of [
    'check -a',
    '/work/app',
    '/other/path',
    '/also/touched',
    'Request access',
    'Read a second directory',
    '{"site":"https://example.test/work"}',
    'old.ts',
    'changed.ts',
    'new.ts',
    'original',
    'before change',
    'after change',
    'new file',
    '删除这个文件',
    '也会改动，看不到内容',
  ]) {
    expect(container.textContent).toContain(text)
  }
  expect(screen.getByText('额外参数')).toBeVisible()
  expect(screen.getByText('附加说明')).toBeVisible()
  expect(container.querySelector('a')).toBeNull()
})

it('shows the difference between an empty file and a deletion', async () => {
  await show({ detail: { diffs: [{ path: 'empty', oldText: 'previous', newText: '' }] } })
  expect(screen.getByText('空文件')).toBeVisible()
  expect(screen.queryByText('删除这个文件')).toBeNull()
})

it('reveals invisible and directional characters in every approval field without interpreting tags', async () => {
  const { container } = await show({
    title: 'echo\u200Bword',
    toolKind: 'tool\u2063kind',
    detail: {
      command: 'cmd\targ\nrun\u001B',
      cwd: '/repo/\u202Efile',
      paths: ['/path/\uFEFFfolder', '/also/\u034Fname'],
      notes: ['https://example.test/\u2066evil', '<script>marker</script>'],
      otherInput: '{"mode":"\u200Etest"}',
      diffs: [{ path: 'file\u00A0name', oldText: 'prev\u2028text', newText: 'next\u2029text' }],
    },
    options: [{ kind: 'reject_once', optionId: 'x', label: 'Choice\u2067title' }],
  })
  for (const hex of [
    '200B',
    '2063',
    '0009',
    '000A',
    '001B',
    '202E',
    'FEFF',
    '034F',
    '2066',
    '200E',
    '00A0',
    '2028',
    '2029',
    '2067',
  ]) {
    expect(container.textContent!.includes('U+' + hex)).toBe(true)
    // 列表自身会在各项间换行。命令内部的换行只能以可见记号出现。
    const field = hex === '000A' ? container.querySelector('.approval-command')! : container
    expect(field.textContent!.includes(String.fromCodePoint(parseInt(hex, 16))), hex).toBe(false)
  }
  expect(container.querySelector('script')).toBeNull()
  expect(container.textContent).toContain('<script>marker</script>')
})

it('keeps missing details and truncation warnings right next to the options', async () => {
  await show({ detail: { truncated: true } })
  const choice = screen.getByRole('button', { name: '允许一次' })
  const decisions = within(choice.closest('footer')!)
  expect(decisions.getByText(/agent 没有说明要做什么/)).toBeVisible()
  expect(decisions.getByText(/内容没有显示全/)).toBeVisible()
  expect(choice.getAttribute('aria-describedby')).toBeTruthy()
})

it('makes it clear when a pending request can only be cancelled', async () => {
  await show({ options: [] })
  expect(screen.getByText(/只能取消回合/)).toBeVisible()
  expect(screen.queryByRole('button')).toBeNull()
})

it.each([
  ['允许一次', 'a1'],
  ['始终允许', 'a2'],
  ['拒绝', 'r1'],
  ['始终拒绝', 'r2'],
])('sends the exact id for %s', async (name, id) => {
  const { onAnswer } = await show()
  fireEvent.click(screen.getByRole('button', { name }))
  expect(onAnswer).toHaveBeenCalledTimes(1)
  expect(onAnswer).toHaveBeenCalledWith('call/2', id)
})

it('uses the local action label and shows extra scope from the agent separately', async () => {
  await show({ options: [{ kind: 'allow_always', optionId: 'y', label: 'Never' }] }, 'en')
  expect(screen.getByRole('button', { name: 'Always allow' })).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Never' })).toBeNull()
  expect(screen.getByText('Never')).toBeVisible()
})

it('blocks answers when disconnected or pending acknowledgement and shows the choice on completion', async () => {
  const { onAnswer, rerender, tree } = await show()
  for (const flags of [
    [true, false],
    [false, true],
  ] as const) {
    rerender(tree(approval, flags[0], flags[1]))
    const submit = screen.getByRole('button', { name: '允许一次' })
    expect(submit).toBeDisabled()
    fireEvent.click(submit)
  }
  expect(onAnswer).not.toHaveBeenCalled()
  rerender(tree({ ...approval, state: { status: 'answered', optionId: 'r1' } }))
  expect(screen.getByText(/已回答/)).toBeVisible()
  expect(screen.getByText('拒绝')).toBeVisible()
  expect(screen.queryByRole('button')).toBeNull()
  rerender(tree({ ...approval, state: { status: 'expired' } }))
  expect(screen.getByText(/已失效/)).toBeVisible()
  expect(screen.queryByRole('button')).toBeNull()
})

it('keeps a thousand files accessible without eagerly constructing every diff', async () => {
  const diffs = Array.from({ length: 1000 }, (_, i) => ({
    path: 'path-' + i,
    oldText: 'before',
    newText: 'after',
  }))
  const { container } = await show({ detail: { diffs } })
  expect(container.querySelectorAll('*').length).toBeLessThan(800)
  expect(container.textContent).toContain('path-0')
  expect(container.textContent).toContain('1000')
  const next = screen.getByRole('button', { name: '下一组文件' })
  fireEvent.click(next)
  expect(container.textContent).not.toContain('path-0')
  fireEvent.click(screen.getByRole('button', { name: '上一组文件' }))
  expect(container.textContent).toContain('path-0')
})

it('keeps line breaks in file comparisons and marks other invisible characters', async () => {
  const { container } = await show({
    detail: { diffs: [{ path: 'sample.ts', oldText: 'one\ntwo\u200C', newText: 'one\nthree\n' }] },
  })
  expect(container.textContent).toContain('one\ntwo⟦U+200C⟧')
  expect(container.textContent).toContain('one\nthree\n')
})

it('resolves every description reference and only offers actionable options', async () => {
  await show()
  const button = screen.getByRole('button', { name: '允许一次' })
  for (const id of button.getAttribute('aria-describedby')!.split(' ')) {
    expect(document.getElementById(id)).toBeVisible()
  }
})

it('marks hidden details when the command exceeds the preview length', async () => {
  const { container } = await show({
    detail: { command: 'x'.repeat(60000) + ' verify-this-last-part' },
  })
  expect(container.textContent!.includes('verify-this-last-part')).toBe(false)
  const footer = screen.getByRole('button', { name: '允许一次' }).closest('footer')!
  expect(within(footer).getByText(/展开并查阅/)).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: /展开全文/ }))
  expect(container.textContent!.includes('verify-this-last-part')).toBe(true)
})

it.each([
  ['zh', 'allow_always', 'Always', /选项编号重复.*只能取消回合/],
  ['en', 'reject_once', 'No', /duplicate option IDs.*only cancel the turn/i],
] as const)(
  'blocks the whole approval with duplicate option IDs (%s)',
  async (lang, kind, label, warning) => {
    const { onAnswer } = await show(
      {
        options: [
          { kind: 'reject_once', optionId: 'same', label: 'No' },
          { kind: 'allow_once', optionId: 'different', label: 'Once' },
          { kind, optionId: 'same', label },
        ],
      },
      lang,
    )
    for (const button of screen.queryAllByRole('button')) fireEvent.click(button)
    expect(onAnswer).not.toHaveBeenCalled()
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.getByRole('alert')).toHaveTextContent(warning)
    expect(screen.getByText('check')).toBeVisible()
  },
)

it('shows an approval choice only for one exact match on an answered record', async () => {
  const options: ApprovalBody['options'] = [
    { kind: 'allow_always', optionId: 'dup', label: 'Always' },
    { kind: 'reject_once', optionId: 'dup', label: 'No' },
    { kind: 'allow_once', optionId: 'unique', label: 'Once' },
  ]
  const { tree, rerender } = await show({ options, state: { status: 'answered', optionId: 'dup' } })
  expect(screen.getByText('已回答')).toBeVisible()
  expect(screen.queryByText(/始终允许|拒绝|Always|No/)).toBeNull()
  expect(screen.queryByText(/只能取消回合/)).toBeNull()
  rerender(tree({ ...approval, options, state: { status: 'answered', optionId: 'missing' } }))
  expect(screen.queryByText(/允许|拒绝/)).toBeNull()
  rerender(tree({ ...approval, options, state: { status: 'answered', optionId: 'unique' } }))
  expect(screen.getByText('允许一次')).toBeVisible()
  rerender(tree({ ...approval, options, state: { status: 'expired', optionId: 'unique' } }))
  expect(screen.getByText('已失效')).toBeVisible()
  expect(screen.queryByText('允许一次')).toBeNull()
})
