/** 返回嵌套对象里所有叶子的点分键，排好序。用来比对各语言文件。 */
export function flatKeys(obj: unknown): string[] {
  return leafKeys(obj, []).sort()
}

function leafKeys(value: unknown, path: string[]): string[] {
  if (typeof value !== 'object' || value === null) return [path.join('.')]
  return Object.entries(value).flatMap(([key, child]) => leafKeys(child, [...path, key]))
}
