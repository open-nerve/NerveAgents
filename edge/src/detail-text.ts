// 控制字符和双向标记可见，制表、换行保留。不同驱动和最终编码使用同一规则。
export function plain(text: string) {
  return text.replace(/[\p{Cc}\p{Cs}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu, (c) =>
    c === '\t' || c === '\n' ? c : '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
  )
}

// plain() 的转义是一个完整的显示单元。前后各看五个位置即可判断切点是否落在其中。
// 转义全是 ASCII，同样适用于已按 UTF-8 字符边界对齐的字节位置。
export function wholeEscape(value: Buffer | string, at: number, tail: boolean) {
  const start = Math.max(0, at - 5)
  const window =
    typeof value === 'string' ? value.slice(start, at + 5) : value.toString('latin1', start, at + 5)
  const mark = window.search(/\\u[0-9a-f]{4}/i)
  if (mark === -1) return at
  return start + mark + (tail ? 6 : 0)
}
