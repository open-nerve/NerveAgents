import { Component, memo, useState, type ReactNode } from 'react'
import { WrapText } from 'lucide-react'
import Markdown, { type Components } from 'react-markdown'
import { useTranslation } from 'react-i18next'
import remarkBreaks from 'remark-breaks'
import { remarkMessages } from './remarkMessages.js'
import { MessageCopy } from './MessageCopy.js'

// 防止命令、路径和审批文字被控制字符隐藏或改写阅读顺序。普通空格由 CSS 原样保留。
const invisible =
  /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}\u00A0\u1680\u2000-\u200A\u202F\u205F\u2800\u3000]/u
const markers = new RegExp(invisible.source, 'gu')
export function visibleText(text: string, file = false) {
  return text.replace(markers, (char) =>
    file && char === '\n'
      ? char
      : '⟦U+' + char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0') + '⟧',
  )
}

export const previewLength = 12288

function preview(text: string, live: boolean) {
  if (live) {
    // 不让滚动中的长回复一直停在开头，避免截到 UTF-16 代理对中间。
    const start = text.length - previewLength
    const first = text.charCodeAt(start)
    return text.slice(first >= 0xdc00 && first <= 0xdfff ? start + 1 : start)
  }
  const limit = previewLength
  const last = text.charCodeAt(limit - 1)
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit)
}

// Markdown 的网址可能已被转为百分号编码。只放行完整的网页地址，不让路径指向部署内的接口。
function webLink(value: string) {
  if (!/^https?:\/\//i.test(value)) return ''
  try {
    const url = new URL(value)
    if (url.username || url.password || invisible.test(decodeURIComponent(value))) return ''
    return url.href
  } catch {
    return ''
  }
}

function BlockedImage({ alt }: { alt?: string | undefined }) {
  const { t } = useTranslation()
  return (
    <span className="muted">
      [{t('timeline.image')}
      {alt && ' · ' + alt}]
    </span>
  )
}

function MessageTable({ children }: { children?: ReactNode }) {
  const { t } = useTranslation()
  return (
    <div className="na-table-wrap" role="group" aria-label={t('timeline.table')} tabIndex={0}>
      <table>{children}</table>
    </div>
  )
}

const CodeBlock: NonNullable<Components['pre']> = ({ children, node }) => {
  const { t } = useTranslation()
  const [wrap, setWrap] = useState(false)
  const code = node?.children[0]
  if (code?.type !== 'element' || code.tagName !== 'code') return <pre>{children}</pre>
  const content = code.children[0]
  const classes = code.properties.className
  const language = Array.isArray(classes)
    ? classes.find((c) => typeof c === 'string' && c.startsWith('language-'))
    : undefined
  // Markdown 转换器会在代码末尾额外添加一个换行。保留原有空行、空格和缩进。
  const text = content?.type === 'text' ? content.value.replace(/\n$/, '') : ''
  const label = typeof language === 'string' ? language.slice(9) : t('timeline.codeBlock')
  return (
    <div className="na-code">
      <div className="na-code-head">
        <bdi>{label}</bdi>
        {text && (
          <>
            <button
              data-layout
              type="button"
              className="na-message-tool"
              title={t('timeline.wrap')}
              aria-label={t('timeline.wrap')}
              aria-pressed={wrap}
              onClick={() => setWrap(!wrap)}
            >
              <WrapText size={16} />
            </button>
            <MessageCopy text={text} code />
          </>
        )}
      </div>
      <pre tabIndex={0} aria-label={label} className={wrap ? 'na-wrap-code' : undefined}>
        {children}
      </pre>
    </div>
  )
}

function TaskMarker({ checked }: { checked: boolean }) {
  const { t } = useTranslation()
  return (
    <input
      type="checkbox"
      checked={checked}
      disabled
      aria-label={t(checked ? 'timeline.taskDone' : 'timeline.taskOpen')}
    />
  )
}

const markdownComponents: Components = {
  pre: CodeBlock,
  input: ({ checked }) => <TaskMarker checked={!!checked} />,
  table: MessageTable,
  th: ({ children, style }) => (
    <th scope="col" style={style}>
      {children}
    </th>
  ),
  a: ({ href, children }) =>
    href ? (
      <a href={href} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    ) : (
      <span>{children}</span>
    ),
  img: ({ alt }) => <BlockedImage alt={alt} />,
}

// 不把大量嵌套或超长输入直接交给递归的 Markdown 解析器。实时内容在整段落盘前保留原文。
function simpleEnough(text: string) {
  // 分隔线和标识符中的连字符不增加嵌套深度。仍要限制连续列表标记和引用。
  const syntax = text.replace(/-{2,}|(?:\+|\d{1,9}[.)])(?=\s)/g, '-')
  return (
    !/(?:[>[\]*_~-]\s*){64}/u.test(syntax) &&
    (syntax.match(/[>[\]*_~\x60\n\r]|-(?=\s)/g)?.length ?? 0) < 500
  )
}

export function canFormat(text: string) {
  return text.length <= previewLength && simpleEnough(text)
}

// 未预见的 Markdown 解析错误也只能影响这一条，保留其他记录、输入区和审批。
class RenderReply extends Component<{ children: ReactNode; fallback: ReactNode }> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  render() {
    return this.state.failed ? this.props.fallback : this.props.children
  }
}

export const TimelineText = memo(function TimelineText({
  text,
  markdown = false,
  live = false,
  approval = false,
  file = false,
}: {
  text: string
  markdown?: boolean
  live?: boolean
  approval?: boolean
  file?: boolean
}) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const long = text.length > previewLength
  if (markdown && canFormat(text)) {
    return (
      <RenderReply
        fallback={
          <div className="na-text">
            <small className="muted">{t('timeline.complex')}</small>
            <span dir="auto">{text}</span>
          </div>
        }
      >
        <div className="na-markdown">
          <Markdown
            remarkPlugins={[remarkMessages, remarkBreaks]}
            components={markdownComponents}
            urlTransform={webLink}
          >
            {text}
          </Markdown>
        </div>
      </RenderReply>
    )
  }
  const shown = long && !expanded ? preview(text, live) : text
  return (
    <div className="na-text">
      {live && long && !expanded && <small className="muted">{t('timeline.latest')}</small>}
      {markdown && !long && <small className="muted">{t('timeline.complex')}</small>}
      <span dir={approval ? 'ltr' : 'auto'}>{approval ? visibleText(shown, file) : shown}</span>
      {long && (
        <div className="na-text-more">
          <button
            data-layout
            type="button"
            className="subtle"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {t(expanded ? 'timeline.collapse' : 'timeline.expand')}
          </button>
          {markdown && <small>{t('timeline.plain')}</small>}
        </div>
      )}
    </div>
  )
})
