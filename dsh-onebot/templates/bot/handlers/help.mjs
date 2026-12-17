export default {
  name: 'help',
  description: '列出当前加载的代码处理器',
  match(ctx) {
    return /^(?:help|\/help|帮助)$/i.test(ctx.text)
  },
  async handle(ctx) {
    const lines = ctx.handlers.map((handler) => {
      const description = handler.description ? `：${handler.description}` : ''
      return `- ${handler.name}${description}`
    })
    return ['当前已加载的处理器：', ...lines, '', '没有匹配的消息会交给 DSH 会话处理。'].join('\n')
  },
}
