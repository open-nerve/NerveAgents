import { basePath } from '../api/base.js'

// 共享域名下可以有多个部署。禁用本地存储时，当前页面照样能用。
type Preference = 'scope' | 'language'

function name(key: Preference) {
  return 'nerveagents:' + basePath() + ':' + key
}

export function preference(key: Preference) {
  try {
    return localStorage.getItem(name(key))
  } catch {
    return null
  }
}

export function remember(key: Preference, value: string) {
  try {
    localStorage.setItem(name(key), value)
  } catch {
    // 隐私模式下，下次加载时重新选择。
  }
}
