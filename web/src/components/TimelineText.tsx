import { memo, useState, type ReactNode } from 'react'
import Markdown, { type Components } from 'react-markdown'
import { useTranslation } from 'react-i18next'
import { remarkTables } from './remarkTables.js'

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

function preview(text: string) {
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

const markdownComponents: Components = {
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
  return (
    !/(?:[>[\]*_~-]\s*){64}/u.test(text) && (text.match(/[>[\]*_~\x60\n-]/g)?.length ?? 0) < 500
  )
}

export const TimelineText = memo(function TimelineText({
  text,
  markdown = false,
  approval = false,
  file = false,
}: {
  text: string
  markdown?: boolean
  approval?: boolean
  file?: boolean
}) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const long = text.length > previewLength
  if (markdown && !long && simpleEnough(text)) {
    return (
      <div className="na-markdown">
        <Markdown
          remarkPlugins={[remarkTables]}
          components={markdownComponents}
          urlTransform={webLink}
        >
          {text}
        </Markdown>
      </div>
    )
  }
  const shown = long && !expanded ? preview(text) : text
  return (
    <div className="na-text">
      <span dir={approval ? 'ltr' : 'auto'}>{approval ? visibleText(shown, file) : shown}</span>
      {long && (
        <div className="na-text-more">
          <button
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
