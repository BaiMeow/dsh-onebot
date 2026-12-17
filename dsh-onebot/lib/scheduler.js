/**
 * Persistent one-shot timer and 5-field cron scheduler for autonomous Agent runs.
 *
 * Schedules are stored as JSON inside the bot workspace (e.g. bot/data/schedules.json)
 * so they survive container restarts. Cron expressions are evaluated in the
 * configured IANA time zone (default Asia/Shanghai).
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'

const MAX_TIMEOUT_MS = 60 * 1000
const MAX_CRON_SEARCH_MINUTES = 366 * 24 * 60

function parseCronField(raw, min, max, { wrapSeven = false } = {}) {
  const text = String(raw ?? '').trim()
  if (text === '') throw new Error('empty cron field')
  const values = new Set()
  for (const part of text.split(',')) {
    const piece = part.trim()
    if (piece === '') throw new Error(`empty list item in cron field "${text}"`)
    const stepParts = piece.split('/')
    if (stepParts.length > 2) throw new Error(`invalid step syntax in "${piece}"`)
    const rangePart = stepParts[0]
    const step = stepParts.length === 2 ? Number(stepParts[1]) : 1
    if (!Number.isInteger(step) || step < 1) {
      throw new Error(`invalid step "${stepParts[1]}" in cron field "${text}"`)
    }
    let start
    let end
    if (rangePart === '*') {
      start = min
      end = max
    } else if (rangePart.includes('-')) {
      const bounds = rangePart.split('-')
      if (bounds.length !== 2) throw new Error(`invalid range "${rangePart}" in cron field "${text}"`)
      start = Number(bounds[0])
      end = Number(bounds[1])
      if (!Number.isInteger(start) || !Number.isInteger(end) || start > end) {
        throw new Error(`invalid range "${rangePart}" in cron field "${text}"`)
      }
    } else {
      start = Number(rangePart)
      if (!Number.isInteger(start)) throw new Error(`invalid number "${rangePart}" in cron field "${text}"`)
      end = stepParts.length === 2 ? max : start
    }
    const upper = wrapSeven ? max + 1 : max
    if (start < min || end > upper) {
      throw new Error(`value out of range [${min}, ${upper}] in cron field "${text}"`)
    }
    for (let value = start; value <= end; value += step) {
      values.add(wrapSeven && value === 7 ? 0 : value)
    }
  }
  return values
}

/**
 * Parse a standard 5-field cron expression: minute hour dayOfMonth month dayOfWeek.
 * @param {string} expression cron expression.
 */
export function parseCronExpression(expression) {
  const trimmed = typeof expression === 'string' ? expression.trim() : ''
  const fields = trimmed.split(/\s+/)
  if (fields.length !== 5) {
    throw new Error('cron expression must have 5 space-separated fields: minute hour day month weekday')
  }
  const minute = parseCronField(fields[0], 0, 59)
  const hour = parseCronField(fields[1], 0, 23)
  const dayOfMonth = parseCronField(fields[2], 1, 31)
  const month = parseCronField(fields[3], 1, 12)
  const dayOfWeek = parseCronField(fields[4], 0, 6, { wrapSeven: true })
  return {
    expression: fields.join(' '),
    minute,
    hour,
    dayOfMonth,
    month,
    dayOfWeek,
    domWildcard: fields[2] === '*',
    dowWildcard: fields[4] === '*',
  }
}

const WEEKDAY_MAP = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }

function makeFormatter(timeZone) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    weekday: 'short',
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23',
  })
}

function zonedParts(ms, formatter) {
  const parts = formatter.formatToParts(new Date(ms))
  const map = {}
  for (const part of parts) map[part.type] = part.value
  const hour = Number(map.hour) % 24
  return {
    month: Number(map.month),
    dayOfMonth: Number(map.day),
    dayOfWeek: WEEKDAY_MAP[map.weekday] ?? 0,
    hour,
    minute: Number(map.minute),
  }
}

/**
 * Compute the next UTC epoch milliseconds strictly after `afterMs` that matches
 * the parsed cron expression in `timeZone`.
 * @param {ReturnType<typeof parseCronExpression> | string} cron parsed or raw cron expression.
 * @param {number} afterMs reference epoch ms.
 * @param {string} timeZone IANA time zone.
 * @returns {number | undefined}
 */
export function nextCronTime(cron, afterMs, timeZone = 'Asia/Shanghai') {
  const parsed = typeof cron === 'string' ? parseCronExpression(cron) : cron
  const formatter = makeFormatter(timeZone)
  // Start at the next whole minute strictly after afterMs.
  let candidate = Math.floor(afterMs / 60000) * 60000 + 60000
  for (let checked = 0; checked < MAX_CRON_SEARCH_MINUTES; checked += 1) {
    const p = zonedParts(candidate, formatter)
    if (!parsed.month.has(p.month)) {
      // Jump ahead by 1 hour when month doesn't match (safe across all TZ offsets).
      candidate += 60 * 60000
      checked += 59
      continue
    }
    const domMatch = parsed.dayOfMonth.has(p.dayOfMonth)
    const dowMatch = parsed.dayOfWeek.has(p.dayOfWeek)
    const dayMatch = (parsed.domWildcard && parsed.dowWildcard)
      ? true
      : parsed.domWildcard
        ? dowMatch
        : parsed.dowWildcard
          ? domMatch
          : (domMatch || dowMatch)
    if (!dayMatch) {
      candidate += 60 * 60000
      checked += 59
      continue
    }
    if (!parsed.hour.has(p.hour)) {
      candidate += 60000
      continue
    }
    if (parsed.minute.has(p.minute)) return candidate
    candidate += 60000
  }
  return undefined
}

function parseRunAt(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.floor(value)
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Date.parse(value.trim())
    if (Number.isFinite(parsed)) return parsed
  }
  throw new Error('runAt must be a valid ISO-8601 date string or epoch milliseconds')
}

export class ScheduleManager {
  /**
   * @param {object} options manager options.
   * @param {string} options.file path to schedules.json inside workspace.
   * @param {string} options.timeZone IANA time zone.
   * @param {any} options.logger Cordis logger.
   * @param {(task: any) => Promise<void>} options.onTrigger callback invoked when a task fires.
   * @param {() => number} [options.now] clock override for tests.
   */
  constructor({ file, timeZone = 'Asia/Shanghai', logger, onTrigger, now = () => Date.now() }) {
    this.file = file
    this.timeZone = timeZone
    this.logger = logger
    this.onTrigger = onTrigger
    this.now = now
    this.tasks = new Map()
    this.running = new Set()
    this.timer = undefined
    this.started = false
    this.disposed = false
    this.saveChain = Promise.resolve()
  }

  setTimeZone(timeZone) {
    if (this.timeZone === timeZone) return
    this.timeZone = timeZone
    const current = this.now()
    for (const task of this.tasks.values()) {
      if (task.enabled && task.kind === 'cron' && task.cron) {
        try {
          task.nextRunAt = nextCronTime(task.cron, current, this.timeZone) ?? null
        } catch {
          task.nextRunAt = null
        }
      }
    }
    if (this.started) this.#armTimer()
    void this.#persist()
  }

  async start() {
    if (this.disposed || this.started) return
    this.started = true
    await this.#load()
    this.#armTimer()
  }

  stop() {
    this.disposed = true
    this.started = false
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
  }

  async #load() {
    let raw
    try {
      raw = await readFile(this.file, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return
      this.logger?.warn?.(`[onebot] cannot read schedules file "${this.file}": ${error?.message ?? error}`)
      return
    }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      this.logger?.warn?.(`[onebot] schedules file "${this.file}" is invalid JSON (${error?.message ?? error}); starting empty`)
      return
    }
    const items = Array.isArray(parsed?.tasks) ? parsed.tasks : (Array.isArray(parsed) ? parsed : [])
    const current = this.now()
    for (const item of items) {
      if (item === null || typeof item !== 'object' || typeof item.id !== 'string' || typeof item.prompt !== 'string') {
        continue
      }
      const task = {
        id: item.id,
        name: typeof item.name === 'string' && item.name.trim() !== '' ? item.name.trim() : item.id,
        kind: item.kind === 'cron' ? 'cron' : 'once',
        cron: typeof item.cron === 'string' ? item.cron : undefined,
        runAt: typeof item.runAt === 'number' ? item.runAt : undefined,
        prompt: item.prompt,
        chatKey: typeof item.chatKey === 'string' && item.chatKey !== '' ? item.chatKey : undefined,
        sessionId: typeof item.sessionId === 'string' && item.sessionId !== '' ? item.sessionId : undefined,
        enabled: item.enabled !== false,
        maxRuns: typeof item.maxRuns === 'number' && Number.isInteger(item.maxRuns) && item.maxRuns > 0 ? item.maxRuns : undefined,
        runCount: typeof item.runCount === 'number' && item.runCount >= 0 ? item.runCount : 0,
        createdAt: typeof item.createdAt === 'number' ? item.createdAt : current,
        lastRunAt: typeof item.lastRunAt === 'number' ? item.lastRunAt : null,
        lastError: typeof item.lastError === 'string' ? item.lastError : null,
        nextRunAt: null,
      }
      if (task.enabled) {
        if (task.kind === 'cron' && task.cron) {
          try {
            task.nextRunAt = nextCronTime(task.cron, current, this.timeZone) ?? null
          } catch {
            task.enabled = false
            task.lastError = 'invalid cron expression'
          }
        } else if (task.kind === 'once' && typeof task.runAt === 'number') {
          if (task.runAt <= current) {
            // Missed one-shot while offline: mark disabled rather than firing stale reminders unexpectedly.
            task.enabled = false
            task.nextRunAt = null
          } else {
            task.nextRunAt = task.runAt
          }
        } else {
          task.enabled = false
        }
      }
      this.tasks.set(task.id, task)
    }
    if (this.tasks.size > 0) {
      this.logger?.info?.(`[onebot] loaded ${this.tasks.size} scheduled task(s) from ${this.file}`)
    }
  }

  #persist() {
    const payload = JSON.stringify({
      version: 1,
      tasks: [...this.tasks.values()],
    }, null, 2) + '\n'
    const dir = path.dirname(this.file)
    const temp = `${this.file}.${process.pid}.${Date.now()}.tmp`
    this.saveChain = this.saveChain.then(async () => {
      await mkdir(dir, { recursive: true })
      await writeFile(temp, payload, 'utf8')
      await rename(temp, this.file)
    }).catch((error) => {
      this.logger?.warn?.(`[onebot] failed to persist schedules: ${error?.message ?? error}`)
    })
    return this.saveChain
  }

  /**
   * Create and persist a scheduled task.
   * @param {object} input task parameters.
   */
  async create(input) {
    const prompt = typeof input?.prompt === 'string' ? input.prompt.trim() : ''
    if (prompt === '') throw new Error('prompt is required')
    const hasCron = typeof input?.cron === 'string' && input.cron.trim() !== ''
    const hasRunAt = input?.runAt !== undefined && input?.runAt !== null && input?.runAt !== ''
    const hasDelay = input?.delaySeconds !== undefined && input?.delaySeconds !== null
    const modes = [hasCron, hasRunAt, hasDelay].filter(Boolean).length
    if (modes !== 1) {
      throw new Error('specify exactly one of: cron, runAt, or delaySeconds')
    }

    const current = this.now()
    let kind
    let cron
    let runAt
    let nextRunAt

    if (hasCron) {
      const parsed = parseCronExpression(input.cron)
      kind = 'cron'
      cron = parsed.expression
      nextRunAt = nextCronTime(parsed, current, this.timeZone)
      if (nextRunAt === undefined) throw new Error(`cron expression "${cron}" has no upcoming run time`)
    } else if (hasDelay) {
      const seconds = Number(input.delaySeconds)
      if (!Number.isFinite(seconds) || seconds < 1) {
        throw new Error('delaySeconds must be a number >= 1')
      }
      kind = 'once'
      runAt = current + Math.round(seconds * 1000)
      nextRunAt = runAt
    } else {
      const target = parseRunAt(input.runAt)
      if (target <= current) throw new Error('runAt must be in the future')
      kind = 'once'
      runAt = target
      nextRunAt = target
    }

    let maxRuns
    if (input?.maxRuns !== undefined && input?.maxRuns !== null) {
      const parsedMax = Number(input.maxRuns)
      if (!Number.isInteger(parsedMax) || parsedMax < 1) {
        throw new Error('maxRuns must be an integer >= 1')
      }
      maxRuns = parsedMax
    }

    const id = randomUUID().slice(0, 8)
    const name = typeof input?.name === 'string' && input.name.trim() !== ''
      ? input.name.trim()
      : (kind === 'cron' ? `cron-${id}` : `timer-${id}`)

    const task = {
      id,
      name,
      kind,
      cron,
      runAt,
      prompt,
      chatKey: typeof input?.chatKey === 'string' && input.chatKey.trim() !== '' ? input.chatKey.trim() : undefined,
      sessionId: typeof input?.sessionId === 'string' && input.sessionId.trim() !== '' ? input.sessionId.trim() : undefined,
      enabled: true,
      maxRuns,
      runCount: 0,
      createdAt: current,
      lastRunAt: null,
      lastError: null,
      nextRunAt,
    }
    this.tasks.set(id, task)
    if (this.started) this.#armTimer()
    await this.#persist()
    return { ...task }
  }

  list() {
    return [...this.tasks.values()].map((task) => ({ ...task }))
  }

  get(id) {
    const task = this.tasks.get(String(id ?? '').trim())
    return task === undefined ? undefined : { ...task }
  }

  async remove(id) {
    const key = String(id ?? '').trim()
    const existed = this.tasks.delete(key)
    if (existed) {
      if (this.started) this.#armTimer()
      await this.#persist()
    }
    return existed
  }

  async setEnabled(id, enabled) {
    const key = String(id ?? '').trim()
    const task = this.tasks.get(key)
    if (task === undefined) return undefined
    task.enabled = Boolean(enabled)
    const current = this.now()
    if (task.enabled) {
      if (task.kind === 'cron' && task.cron) {
        task.nextRunAt = nextCronTime(task.cron, current, this.timeZone) ?? null
      } else if (task.kind === 'once' && typeof task.runAt === 'number' && task.runAt > current) {
        task.nextRunAt = task.runAt
      } else {
        throw new Error('one-shot task time is already in the past; create a new schedule instead')
      }
    } else {
      task.nextRunAt = null
    }
    if (this.started) this.#armTimer()
    await this.#persist()
    return { ...task }
  }

  summary() {
    const all = [...this.tasks.values()]
    return {
      total: all.length,
      enabled: all.filter((task) => task.enabled).length,
      running: this.running.size,
    }
  }

  #armTimer() {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    if (this.disposed || !this.started) return
    let earliest = Infinity
    for (const task of this.tasks.values()) {
      if (task.enabled && typeof task.nextRunAt === 'number' && task.nextRunAt < earliest) {
        earliest = task.nextRunAt
      }
    }
    if (!Number.isFinite(earliest)) return
    const delay = Math.max(10, Math.min(MAX_TIMEOUT_MS, earliest - this.now()))
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.#tick()
    }, delay)
    this.timer.unref?.()
  }

  #tick() {
    if (this.disposed || !this.started) return
    const current = this.now()
    let mutated = false
    for (const task of this.tasks.values()) {
      if (!task.enabled || typeof task.nextRunAt !== 'number') continue
      if (task.nextRunAt > current) continue
      if (this.running.has(task.id)) continue

      // Advance nextRunAt before running so the same tick cannot double-fire.
      task.lastRunAt = current
      task.runCount += 1
      mutated = true
      if (task.kind === 'once' || (task.maxRuns !== undefined && task.runCount >= task.maxRuns)) {
        task.enabled = false
        task.nextRunAt = null
      } else if (task.kind === 'cron' && task.cron) {
        task.nextRunAt = nextCronTime(task.cron, current, this.timeZone) ?? null
        if (task.nextRunAt === null) task.enabled = false
      }
      this.#runTask(task)
    }
    if (mutated) void this.#persist()
    this.#armTimer()
  }

  #runTask(task) {
    this.running.add(task.id)
    const snapshot = { ...task }
    Promise.resolve()
      .then(() => this.onTrigger(snapshot))
      .then(() => {
        const live = this.tasks.get(task.id)
        if (live !== undefined) live.lastError = null
      })
      .catch((error) => {
        const message = error?.message ?? String(error)
        const live = this.tasks.get(task.id)
        if (live !== undefined) live.lastError = message
        this.logger?.error?.(`[onebot] scheduled task "${task.name}" (${task.id}) failed: ${error?.stack ?? error}`)
      })
      .finally(() => {
        this.running.delete(task.id)
        void this.#persist()
      })
  }
}
