export default {
  name: 'flip',
  description: '发送 flip 时随机回复 正面 / 反面',
  match(ctx) {
    return /^flip$/i.test(ctx.text)
  },
  async handle() {
    return Math.random() < 0.5 ? '正面' : '反面'
  },
}
