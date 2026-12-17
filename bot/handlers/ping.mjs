export default {
  name: 'ping',
  description: '发送 ping / 在吗 时回复 pong',
  match(ctx) {
    return /^(?:ping|在吗|在不在)$/i.test(ctx.text)
  },
  async handle() {
    return 'pong'
  },
}
