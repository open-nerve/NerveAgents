import policy from '../../schema/tool-preview-block.json' with { type: 'json' }

// 只匹配值的上下文。规则和样例与 Center 共用，不改写命令中其他文字。
const shell = new RegExp(policy.shell)
const invalid = new RegExp(policy.invalid, 'u')
const rules = policy.rules.map(({ prefix, value, sensitive }) => {
  const key = prefix.replace('@key@', policy.credentialKey)
  const pattern = policy.values[value as keyof typeof policy.values]
  return { re: new RegExp('(' + key + ')(' + pattern + ')', sensitive ? 'gu' : 'giu'), value }
})

// 变量引用不是值。保留外层引号，以及长度裁剪留下的省略号。
function mask(prefix: string, value: string, kind: string) {
  if (kind === 'userinfo') return '***@'
  if (kind === 'rawAuth' && /^(?:bearer|basic|token)$/i.test(value)) return value
  let left = '',
    right = ''
  if (kind === 'word' || kind === 'json') {
    const quote = value.startsWith('\\"') ? '\\"' : value[0]
    if (quote === "'" || quote === '"' || quote === '\\"') {
      // 搜索 'password=' 时，等号后面是外层引号的结尾。
      if (kind === 'word' && prefix.startsWith(quote) && /[=:] *$/.test(prefix)) return value
      left = quote
      if (value.length >= quote.length * 2 && value.endsWith(quote)) right = quote
    }
  }
  const inner = value.slice(left.length, value.length - right.length)
  if (
    !inner ||
    /^\*{0,3}…$/.test(inner) ||
    /^\$(?:[a-z_][a-z0-9_]*|\{[a-z_][a-z0-9_]*\})$/i.test(inner)
  )
    return value
  return left + '***' + right
}

// Codex 会给脚本整体加一层引号。只解开能原样还原的这一层，
// 否则首个赋值会吃掉所有参数，内层的带引号参数也可能只遮住一部分。
export function maskToolPreview(line: string): string | undefined {
  if (!line.trim() || /[\ud800-\udfff]/u.test(line) || invalid.test(line)) return
  const prefix = shell.exec(line)?.[0]
  if (prefix) {
    const quote = prefix.slice(-1)
    const escaped = quote === "'" ? "'\\''" : '\\"'
    const tail = line.length > prefix.length && line.endsWith(quote) ? quote : ''
    const body = line.slice(prefix.length, line.length - tail.length)
    if (!body.replaceAll(escaped, '').includes(quote)) {
      const value = maskValues(body.replaceAll(escaped, quote))
      return prefix + value.replaceAll(quote, escaped) + tail
    }
  }
  return maskValues(line)
}

function maskValues(line: string) {
  for (const { re, value } of rules) {
    line = line.replace(re, (_, prefix: string, text: string) => prefix + mask(prefix, text, value))
  }
  return line
}

export function safeToolPreview(line: string) {
  return maskToolPreview(line) === line
}
