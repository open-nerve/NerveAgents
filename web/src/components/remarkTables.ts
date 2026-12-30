import type { Root } from 'mdast'
import { gfmTableFromMarkdown } from 'mdast-util-gfm-table'
import { gfmTable } from 'micromark-extension-gfm-table'
import type {} from 'remark-parse'
import type { Plugin } from 'unified'
import { SKIP, visit } from 'unist-util-visit'

// 只启用 GitHub 风格的表格，不改变裸网址、任务清单等其他文字的显示。
export const remarkTables: Plugin<[], Root> = function () {
  const data = this.data()
  const syntax = (data.micromarkExtensions ??= [])
  const nodes = (data.fromMarkdownExtensions ??= [])
  syntax.push(gfmTable())
  nodes.push(gfmTableFromMarkdown())

  return (tree, file) => {
    // 解析器计算位置时忽略开头的一个 BOM，截取原文要从同一位置起算。
    const source = String(file).replace(/^\uFEFF/u, '')
    // 转成 HTML 时每行会按表头列数截短或补齐。保住多出的内容，也防止短输入生成大量空格子。
    let remaining = 1024
    visit(tree, 'table', (table, index, parent) => {
      const columns = table.children[0]!.children.length
      const cells = columns * table.children.length
      if (cells <= remaining && table.children.every((row) => row.children.length <= columns)) {
        remaining -= cells
      } else if (parent && index !== undefined && table.position) {
        const { start, end } = table.position
        parent.children[index] = {
          type: 'code',
          value: source.slice(start.offset, end.offset),
        }
      }
      return SKIP
    })
  }
}
