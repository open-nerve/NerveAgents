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

it('shows the difference between an empty new file and a deletion', async () => {
  await show({ detail: { diffs: [{ path: 'empty', oldText: null, newText: '' }] } })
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
  const next = screen.getByRole('button', { name: '下一组改动' })
  fireEvent.click(next)
  expect(container.textContent).not.toContain('path-0')
  fireEvent.click(screen.getByRole('button', { name: '上一组改动' }))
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

it('distinguishes an empty change fragment from an empty new file and from literal placeholder text', async () => {
  const { container } = await show({
    detail: {
      diffs: [
        { path: 'a.ts', oldText: 'removed', newText: '' },
        { path: 'b.ts', oldText: null, newText: '' },
        { path: 'c.ts', oldText: '空文件', newText: ' ' },
        { path: 'd.ts', oldText: '', newText: '' },
      ],
    },
  })
  const entries = [...container.querySelectorAll<HTMLElement>('.approval-change')].map((section) =>
    within(section),
  )
  expect(entries[0]!.getByText('改动后片段')).toBeVisible()
  expect(entries[0]!.getByText('此处无内容')).toBeVisible()
  expect(entries[0]!.queryByText('空文件')).toBeNull()
  expect(entries[1]!.getByText('空文件')).toBeVisible()
  expect(entries[2]!.getByText('空文件').closest('.na-text')).not.toBeNull()
  expect(entries[2]!.getByText('仅含空白字符')).toBeVisible()
  expect(entries[3]!.getAllByText('此处无内容')).toHaveLength(2)
})

it.each([
  ['allow_for_session', 'allow_always', "Yes, and don't ask again for these files", '本会话允许'],
  ['allow_session', 'allow_always', 'Allow for this session', '本会话允许'],
  [
    'allow_permissions_session',
    'allow_always',
    'Yes, grant these permissions for this session',
    '本会话允许',
  ],
  [
    'allow_permissions_turn',
    'allow_once',
    'Yes, grant these permissions for this turn',
    '本回合允许',
  ],
  [
    'allow_permissions_turn_strict_auto_review',
    'allow_once',
    'Yes, grant for this turn with strict auto review',
    '本回合允许并严格自动审核',
  ],
  ['decline', 'reject_once', 'No, continue without running it', '拒绝并继续'],
  ['cancel', 'reject_once', 'No, and tell Codex what to do differently', '拒绝并取消本次请求'],
  [
    'apply_network_policy_amendment:0',
    'reject_always',
    'No, and block this host in the future',
    '拒绝并屏蔽此主机',
  ],
  [
    'apply_network_policy_amendment:1',
    'allow_always',
    'Yes, and allow this host in the future',
    '允许并记住此主机',
  ],
  [
    'accept_execpolicy_amendment',
    'allow_always',
    "Yes, and don't ask again for commands that start with `git status`",
    '允许并记住命令前缀',
  ],
] as const)(
  'identifies the exact Codex decision for %s before and after answering',
  async (optionId, kind, label, description) => {
    const options = [{ optionId, kind, label }]
    const { tree, rerender, onAnswer } = await show({ options })
    fireEvent.click(screen.getByRole('button', { name: description }))
    expect(onAnswer).toHaveBeenCalledWith(approval.approvalId, optionId)
    expect(screen.getByText(label)).toBeVisible()
    rerender(tree({ ...approval, options, state: { status: 'answered', optionId } }))
    expect(screen.getByText(description)).toBeVisible()
    expect(screen.getByText(label)).toBeVisible()
  },
)

it('does not infer a narrower scope from a familiar option ID or label alone', async () => {
  await show({
    options: [
      { optionId: 'allow_session', label: 'Always grant', kind: 'allow_always' },
      { optionId: 'other', label: 'Allow for this session', kind: 'allow_always' },
      {
        optionId: 'allow_permissions_turn',
        label: 'Yes, grant these permissions for this turn',
        kind: 'reject_once',
      },
    ],
  })
  expect(screen.getAllByRole('button', { name: '始终允许' })).toHaveLength(2)
  expect(screen.getByRole('button', { name: '拒绝' })).toBeVisible()
})

it('flags missing update contents without inferring a rename and counts changes, including repeated paths', async () => {
  await show({
    detail: {
      diffs: Array.from({ length: 13 }, () => ({ path: 'a', oldText: '', newText: '' })),
    },
  })
  expect(screen.getByText('第 1–12 项改动，共 13 项')).toBeVisible()
  const button = screen.getByRole('button', { name: '允许一次' })
  const footer = within(button.closest('footer')!)
  expect(footer.getByText(/没有提供改动前后的内容/)).toBeVisible()
  expect(screen.queryByText(/重命名|空文件/)).toBeNull()
})

it('distinguishes session and persistent choices in the same request in English', async () => {
  await show(
    {
      options: [
        { optionId: 'allow_session', label: 'Allow for this session', kind: 'allow_always' },
        { optionId: 'allow_always', label: 'Always allow', kind: 'allow_always' },
        { optionId: 'decline', label: 'Deny', kind: 'reject_once' },
        { optionId: 'cancel', label: 'Cancel', kind: 'reject_once' },
      ],
    },
    'en',
  )
  for (const name of [
    'Allow for this session',
    'Always allow',
    'Decline and continue',
    'Decline and cancel this request',
  ])
    expect(screen.getByRole('button', { name })).toBeVisible()
})
