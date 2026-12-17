export default {
  name: 'echo',
  description: '发送 "echo <文本>" 回显文本',
  match(ctx) {
    return /^echo(?:\s+[\s\S]*)?$/i.test(ctx.text)
  },
  async handle(ctx) {
    const match = /^echo\s*([\s\S]*)$/i.exec(ctx.text)
    const text = match?.[1]?.trim() ?? ''
    if (text === '') return '用法：echo <文本>'
    return text
  },
}
