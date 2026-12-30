import rules from '../../schema/tool-preview-block.json' with { type: 'json' }

const blocked = rules.map((pattern) => new RegExp(pattern, 'u'))

// 两端只筛查明显的敏感信息。检查时折叠大小写、引号及转义，不改写实际显示内容。
// Edge 在裁剪之前检查完整首行，并再次检查最终保存的字串。
export function safeToolPreview(line: string): boolean {
  if (!line.trim() || /[\ud800-\udfff]/u.test(line)) return false
  const text = line.toLowerCase().replace(/['"\\]/g, '')
  return !blocked.some((pattern) => pattern.test(text))
}
