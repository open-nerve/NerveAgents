// 生产环境由中心在首页注入 base。不从当前路由推测，否则直接打开会话时会错把它当成部署路径。
export function basePath(): string {
  if (!document.querySelector('base[href]')) return '/'
  const base = new URL(document.baseURI)
  if (base.origin !== location.origin || base.pathname.startsWith('//')) {
    throw new Error('invalid deployment path')
  }
  return base.pathname.replace(/\/$/, '') || '/'
}

export function apiUrl(path: string): URL {
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\') || path.includes('#')) {
    throw new Error('invalid API path')
  }
  const base = basePath()
  const prefix = (base === '/' ? '' : base) + '/api'
  const url = new URL(prefix + path, location.origin)
  // URL 解析时会消去 .. 和它的百分号编码形式。
  if (!url.pathname.startsWith(prefix + '/')) throw new Error('invalid API path')
  return url
}

export function wsUrl(view?: 2): string {
  const url = apiUrl('/ws')
  if (view === 2) url.searchParams.set('view', '2')
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  return url.href
}
