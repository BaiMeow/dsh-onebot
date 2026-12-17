// 处理器参考模板。以下划线开头的文件不会被插件加载。
// 复制为 bot/handlers/your-command.mjs 并修改即可。
export default {
  name: 'my-command',
  description: '一两句话说明这个处理器做什么',
  match(ctx) {
    // 返回真值表示匹配这条消息；省略 match 则匹配所有消息。
    return /^my-command(?:\s+([\s\S]+))?$/i.test(ctx.text)
  },
  async handle(ctx) {
    // 可读取：ctx.text、ctx.fullText、ctx.segments、ctx.sender、ctx.chat、
    // ctx.atMe、ctx.userId、ctx.groupId、ctx.isAdmin、ctx.handlers ...
    // 可调用：await ctx.reply('...')、ctx.actions.call(...)、ctx.state.get(...)
    const match = /^my-command(?:\s+([\s\S]+))?$/i.exec(ctx.text)
    const argument = match?.[1]?.trim()
    if (!argument) return '用法：my-command <内容>'

    // 返回字符串会作为回复发送；返回 false / { handled: false } 则交给下一个处理器。
    // 不需要回复时直接 return 即可表示“已处理”。
    return `收到：${argument}`
  },
}
