import type { Nodes, Root } from 'mdast'
import { gfmStrikethroughFromMarkdown } from 'mdast-util-gfm-strikethrough'
import { gfmTaskListItemFromMarkdown } from 'mdast-util-gfm-task-list-item'
import { gfmStrikethrough } from 'micromark-extension-gfm-strikethrough'
import { gfmTaskListItem } from 'micromark-extension-gfm-task-list-item'
import { gfmTableFromMarkdown } from 'mdast-util-gfm-table'
import { gfmTable } from 'micromark-extension-gfm-table'
import type {} from 'remark-parse'
import type { Plugin } from 'unified'
import { SKIP, visit } from 'unist-util-visit'

// 一个引用定义、空链接或它们的组合可能使整条非空消息看起来像空白。
function visible(node: Nodes): boolean {
  if (node.type === 'definition') return false
  if (node.type === 'text') return !!node.value.trim()
  if ('children' in node && node.type !== 'table') return node.children.some(visible)
  return true
}

// 每层列表和引用都占一段左边距，手机上嵌套太深会把正文完全挤出屏幕。
function tooIndented(node: Nodes, depth = 0): boolean {
  if (node.type === 'blockquote' || node.type === 'list') depth++
  return (
    depth > 5 || ('children' in node && node.children.some((child) => tooIndented(child, depth)))
  )
}

// 只扩展表格、双波浪线删除线与任务列表。裸网址不变成链接，单个波浪线仍表示路径或范围。
export const remarkMessages: Plugin<[], Root> = function () {
  const data = this.data()
  const syntax = (data.micromarkExtensions ??= [])
  const nodes = (data.fromMarkdownExtensions ??= [])
  syntax.push(gfmTable(), gfmStrikethrough({ singleTilde: false }), gfmTaskListItem())
  nodes.push(gfmTableFromMarkdown(), gfmStrikethroughFromMarkdown(), gfmTaskListItemFromMarkdown())

  return (tree, file) => {
    // 解析器计算位置时忽略开头的一个 BOM，截取原文要从同一位置起算。
    const source = String(file).replace(/^\uFEFF/u, '')
    if (source.trim() && !visible(tree)) {
      tree.children = [{ type: 'paragraph', children: [{ type: 'text', value: source }] }]
    }
    for (const [i, block] of tree.children.entries()) {
      if (
        (block.type === 'list' || block.type === 'blockquote') &&
        block.position &&
        tooIndented(block)
      ) {
        const { start, end } = block.position
        tree.children[i] = {
          type: 'paragraph',
          children: [{ type: 'text', value: source.slice(start.offset, end.offset) }],
        }
      }
    }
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
