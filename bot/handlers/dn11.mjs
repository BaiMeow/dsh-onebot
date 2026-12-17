const ENDPOINTS = [
  'https://status.dn11.top/api/bgp/DN11',
  'https://monitor.dn11.baimeow.cn/api/bgp/DN11',
]

async function fetchJson(url, timeoutMs = 8000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { accept: 'application/json' },
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

function formatTime(iso) {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date)
}

export default {
  name: 'dn11',
  description: '发送 dn11 查询 DN11 当前在线 AS 数量',
  match(ctx) {
    return /^(?:\/dn11|dn11)(?:\s+as)?$/i.test(ctx.text)
  },
  async handle(ctx) {
    let data
    let lastError
    for (const url of ENDPOINTS) {
      try {
        const json = await fetchJson(url)
        if (json?.code === 0 && Array.isArray(json?.data?.as)) {
          data = json.data
          break
        }
        lastError = new Error(json?.msg || 'unexpected response')
      } catch (error) {
        lastError = error
      }
    }

    if (!data) {
      ctx.logger?.warn?.(`dn11 status fetch failed: ${lastError?.message || lastError}`)
      return '获取 DN11 在线数据失败，请稍后再试'
    }

    const total = data.as.length
    const active = data.as.filter((item) => Array.isArray(item.network) && item.network.length > 0).length
    const updated = formatTime(data.updated_at)
    let reply = `DN11 当前在线 AS：${total} 个`
    if (active !== total) reply += `（其中 ${active} 个有活跃路由）`
    if (updated) reply += `，数据更新于 ${updated}`
    return reply
  },
}
