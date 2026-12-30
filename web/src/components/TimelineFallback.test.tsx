import { fireEvent, render, screen } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { expect, it, vi } from 'vitest'
import { createI18n } from '../i18n/index.js'
import { TimelineText } from './TimelineText.js'

vi.mock('react-markdown', async (load) => {
  const { default: Markdown } = await load<typeof import('react-markdown')>()
  return {
    default: (props: Parameters<typeof Markdown>[0]) => {
      if (props.children === '<b>原样可见</b>') throw new Error('synthetic parser failure')
      return <Markdown {...props} />
    },
  }
})

it('isolates a rendering failure to one reply and leaves the rest of the conversation usable', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const click = vi.fn()
  const { container } = render(
    <I18nextProvider i18n={await createI18n('zh')}>
      <TimelineText text="<b>原样可见</b>" markdown />
      <TimelineText text="**可以阅读**" markdown />
      <button type="button" onClick={click}>
        下一步
      </button>
    </I18nextProvider>,
  )
  expect(container.querySelector('b')).toBeNull()
  expect(screen.getByText('<b>原样可见</b>')).toBeVisible()
  expect(screen.getByText('可以阅读').tagName).toBe('STRONG')
  fireEvent.click(screen.getByRole('button', { name: '下一步' }))
  expect(click).toHaveBeenCalledOnce()
})
