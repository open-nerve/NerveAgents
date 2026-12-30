export const MAX_LIST_ITEMS = 10_000

/** 和中心一样数：不管嵌套在哪一层，每个列表的每一项都算 */
export function countItems(value: unknown): number {
  if (typeof value !== 'object' || value === null) return 0
  const own = Array.isArray(value) ? value.length : 0
  return Object.values(value).reduce<number>((sum, item) => sum + countItems(item), own)
}
