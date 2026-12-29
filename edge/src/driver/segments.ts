// 同一条消息被别的事件隔开时，从第二段开始编号带后缀：m1、m1#2、m1#3。
// 原号本身也可能是 m1#2。先转义分隔符和转义符，使实时消息、落盘和重放用同一套编号。
export function segmentId(base: string, n: number): string {
  const id = base.replaceAll('%', '%25').replaceAll('#', '%23')
  return n === 1 ? id : `${id}#${n}`
}

export function parseSegmentId(id: string): { base: string; n: number } {
  const [, part = id, n = '1'] = /^(.*)#([2-9]|[1-9]\d{1,8})$/s.exec(id) ?? []
  return { base: part.replaceAll('%23', '#').replaceAll('%25', '%'), n: Number(n) }
}
