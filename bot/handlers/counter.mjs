export default {
  name: 'counter',
  description: '计数示例：counter 查看，counter +1 增加',
  match(ctx) {
    return /^(?:counter|\/counter)(?:\s+\+1)?$/i.test(ctx.text)
  },
  async handle(ctx) {
    const key = `counter:${ctx.chat.key}`
    if (/\+\s*1\s*$/.test(ctx.text)) {
      const next = await ctx.state.update(key, 0, (current) => Number(current) + 1)
      return `当前计数：${next}`
    }
    const current = await ctx.state.get(key, 0)
    return `当前计数：${current}`
  },
}
