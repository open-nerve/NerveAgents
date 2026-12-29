import { useRef, useLayoutEffect } from 'react'

// 详情页按资源编号挂载。写操作发出后允许离开，但旧页面不能再导航。
export function usePageActive() {
  const active = useRef(false)
  useLayoutEffect(() => {
    active.current = true
    return () => {
      active.current = false
    }
  }, [])
  return active
}
