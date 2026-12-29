// 一条消息中途被别的事隔开，就分成几段来记。从第二段起编号带后缀：m1、m1#2、m1#3

export const segmentId = (base: string, n: number) => (n === 1 ? base : `${base}#${n}`)

export function parseSegmentId(id: string): { base: string; n: number } {
  const [, base = id, n = '1'] = /^(.*)#([2-9]|[1-9]\d{1,8})$/s.exec(id) ?? []
  return { base, n: Number(n) }
}
