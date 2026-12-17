/**
 * OneBot v11 message helpers: segment normalization, CQ-code parsing, and
 * canonical chat/message views used by handlers and the LLM prompt.
 */

function asText(value) {
  if (value === undefined || value === null) return ''
  return typeof value === 'string' ? value : String(value)
}

/** Decode the four CQ-code escapes in the order required by OneBot v11. */
function unescapeCQ(text) {
  return text
    .replace(/&#44;/g, ',')
    .replace(/&#91;/g, '[')
    .replace(/&#93;/g, ']')
    .replace(/&amp;/g, '&')
}

/**
 * Parse a CQ-code string into OneBot v11 message segments.
 * @param {string} raw CQ-code message.
 * @returns {Array<{type: string, data: Record<string, string>}>}
 */
export function parseCQMessage(raw) {
  const segments = []
  const source = typeof raw === 'string' ? raw : ''
  const pattern = /\[CQ:([A-Za-z0-9_.-]+)((?:,[^\]]*)?)\]/g
  let cursor = 0
  let match
  while ((match = pattern.exec(source)) !== null) {
    if (match.index > cursor) {
      segments.push({ type: 'text', data: { text: unescapeCQ(source.slice(cursor, match.index)) } })
    }
    const data = {}
    const params = match[2] === '' ? [] : match[2].slice(1).split(',')
    for (const param of params) {
      const separator = param.indexOf('=')
      if (separator < 0) continue
      const key = unescapeCQ(param.slice(0, separator))
      const value = unescapeCQ(param.slice(separator + 1))
      if (key !== '') data[key] = value
    }
    segments.push({ type: match[1], data })
    cursor = pattern.lastIndex
  }
  if (cursor < source.length) {
    segments.push({ type: 'text', data: { text: unescapeCQ(source.slice(cursor)) } })
  }
  return segments
}

function normalizeSegment(segment) {
  if (segment === null || typeof segment !== 'object') return undefined
  const type = asText(segment.type)
  if (type === '') return undefined
  const rawData = segment.data
  const data = rawData !== null && typeof rawData === 'object' && !Array.isArray(rawData) ? { ...rawData } : {}
  return { type, data }
}

/**
 * Normalize the message field of a OneBot v11 event, accepting both array and
 * CQ-code string forms (the string form is still emitted by some implementations).
 * @param {Record<string, any>} event OneBot message event.
 * @returns {Array<{type: string, data: Record<string, any>}>}
 */
export function normalizeSegments(event) {
  const source = event?.message
  let segments = []
  if (Array.isArray(source)) {
    segments = source.map(normalizeSegment).filter((item) => item !== undefined)
  } else if (typeof source === 'string') {
    segments = parseCQMessage(source)
  } else if (source !== null && typeof source === 'object') {
    const one = normalizeSegment(source)
    if (one !== undefined) segments = [one]
  } else if (typeof event?.raw_message === 'string') {
    segments = parseCQMessage(event.raw_message)
  }
  return segments
}

/**
 * Human-readable rendering of one segment.
 * @param {{type: string, data: Record<string, any>}} segment normalized segment.
 * @param {string} selfId bot account id.
 */
export function segmentToDisplay(segment, selfId) {
  const data = segment.data ?? {}
  switch (segment.type) {
    case 'text':
      return asText(data.text)
    case 'at': {
      const target = asText(data.qq)
      if (target === selfId) return '@我'
      return `@${asText(data.name) || target}`
    }
    case 'image':
      return '[图片]'
    case 'face':
      return data.id === undefined ? '[表情]' : `[表情:${asText(data.id)}]`
    case 'reply':
      return `[回复:${asText(data.id)}]`
    case 'record':
      return '[语音]'
    case 'video':
      return '[视频]'
    case 'file':
      return `[文件${asText(data.name) ? `:${asText(data.name)}` : ''}]`
    case 'forward':
      return '[合并转发]'
    case 'json':
      return '[卡片消息]'
    case 'share':
      return '[分享]'
    case 'location':
      return '[位置]'
    case 'music':
      return '[音乐]'
    case 'dice':
      return '[骰子]'
    case 'rps':
      return '[猜拳]'
    case 'poke':
      return '[戳一戳]'
    case 'markdown':
      return asText(data.content) || '[Markdown]'
    default:
      return `[${segment.type}]`
  }
}

/**
 * Extract plain text from an ordinary text-bearing content value (string, OneBot
 * message segments, or a DSH message content block array).
 * @param {unknown} content content value.
 * @returns {string}
 */
export function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let text = ''
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') text += block.text
  }
  return text
}

/**
 * Convert an incoming OneBot event into the canonical form the plugin processes.
 * Returns undefined for unsupported, self-authored, or malformed events.
 * @param {Record<string, any>} event raw OneBot event.
 */
export function parseIncomingEvent(event) {
  if (event === null || typeof event !== 'object') return undefined
  if (event.post_type !== 'message') return undefined
  const messageType = event.message_type
  if (messageType !== 'private' && messageType !== 'group') return undefined

  const selfId = asText(event.self_id)
  const userId = asText(event.user_id)
  if (userId === '' || userId === selfId) return undefined

  const groupId = messageType === 'group' ? asText(event.group_id) : ''
  if (messageType === 'group' && groupId === '') return undefined

  const segments = normalizeSegments(event)
  if (segments.length === 0) return undefined

  const rawText = segments
    .filter((segment) => segment.type === 'text')
    .map((segment) => asText(segment.data.text))
    .join('')
  const text = rawText.trim()
  const atMe = segments.some((segment) => segment.type === 'at' && asText(segment.data.qq) === selfId)
  const replySegment = segments.find((segment) => segment.type === 'reply')
  const messageSeqRaw = event.message_seq
  const messageSeq = messageSeqRaw === undefined || messageSeqRaw === null || messageSeqRaw === ''
    ? undefined
    : String(messageSeqRaw)
  const fullText = segments.map((segment) => segmentToDisplay(segment, selfId)).join('')
  const senderRaw = event.sender !== null && typeof event.sender === 'object' ? event.sender : {}
  const nickname = asText(senderRaw.nickname)
  const card = asText(senderRaw.card)
  const chatKey = messageType === 'group' ? `group:${groupId}` : `private:${userId}`
  const chat = messageType === 'group'
    ? { key: chatKey, type: 'group', id: groupId, userId, groupId }
    : { key: chatKey, type: 'private', id: userId, userId }

  return {
    event,
    selfId,
    messageType,
    chatKey,
    chat,
    userId,
    groupId: groupId === '' ? undefined : groupId,
    sender: {
      id: userId,
      nickname,
      card,
      displayName: card || nickname || userId,
      role: asText(senderRaw.role) || undefined,
      title: asText(senderRaw.title) || undefined,
    },
    messageId: event.message_id,
    messageSeq,
    segments,
    rawText,
    text,
    fullText,
    atMe,
    replyTo: replySegment === undefined ? undefined : asText(replySegment.data.id),
    time: typeof event.time === 'number' && Number.isFinite(event.time) ? event.time * 1000 : Date.now(),
  }
}

/**
 * Turn a model-authored reply into plain chat text. QQ does not render
 * Markdown; fenced blocks keep their contents, while backticks/fence markers
 * are removed so commands and paths do not show visible markdown punctuation.
 * @param {unknown} text model reply text.
 * @returns {string}
 */
export function plainChatText(text) {
  let result = typeof text === 'string' ? text : ''
  result = result.replace(/```[^\n]*\n([\s\S]*?)```/g, (_match, body) => body.replace(/\s+$/, ''))
  result = result.replace(/```[^\n]*\n?/g, '').replace(/```/g, '')
  result = result.replace(/`([^`\n]+)`/g, '$1')
  return result.trim()
}

/**
 * Convert an id to the JSON number OneBot v11 expects when it is a safe integer.
 * @param {string|number} value id value.
 */
export function oneBotId(value) {
  const text = asText(value)
  if (/^-?\d+$/.test(text)) {
    const number = Number(text)
    if (Number.isSafeInteger(number)) return number
  }
  return text
}

/**
 * Split one long text into chunks no longer than maxChars, preferring newlines
 * and then spaces as boundaries. Never returns an empty chunk.
 * @param {string} text text to split.
 * @param {number} maxChars positive chunk budget.
 * @returns {string[]}
 */
export function splitText(text, maxChars) {
  const source = typeof text === 'string' ? text : ''
  if (source.length <= maxChars) return source.trim() === '' ? [] : [source]
  const chunks = []
  let remaining = source
  while (remaining.length > maxChars) {
    const window = remaining.slice(0, maxChars)
    let cut = window.lastIndexOf('\n')
    if (cut < Math.floor(maxChars * 0.5)) cut = window.lastIndexOf(' ')
    if (cut < Math.floor(maxChars * 0.5)) cut = maxChars
    const chunk = remaining.slice(0, cut).replace(/\s+$/, '')
    if (chunk !== '') chunks.push(chunk)
    remaining = remaining.slice(cut).replace(/^\s+/, '')
  }
  if (remaining.trim() !== '') chunks.push(remaining)
  return chunks
}
