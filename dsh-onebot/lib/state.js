/**
 * Small JSON-file state store offered to workspace handlers as `ctx.state`.
 * Reads are cached; writes are serialized and atomically replace the file.
 */

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

function clone(value) {
  if (value === undefined) return undefined
  return structuredClone(value)
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * State operations exposed to handlers. Each surface method validates its input
 * so a bad handler fails with a clear message and triggers LLM fallback.
 */
export class JsonState {
  /**
   * @param {string} file absolute JSON file path.
   * @param {{ warn: Function, info: Function }} logger plugin logger.
   */
  constructor(file, logger) {
    this.file = file
    this.logger = logger
    this.data = undefined
    this.loading = undefined
    this.writeChain = Promise.resolve()
  }

  async ensureLoaded() {
    if (this.data !== undefined) return this.data
    if (this.loading === undefined) {
      this.loading = this.load().finally(() => { this.loading = undefined })
    }
    return this.loading
  }

  async load() {
    let text
    try {
      text = await readFile(this.file, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') {
        this.data = {}
        return this.data
      }
      throw error
    }
    try {
      const parsed = JSON.parse(text)
      if (!isPlainObject(parsed)) throw new Error('state root must be a JSON object')
      this.data = parsed
    } catch (error) {
      this.logger.warn(`[onebot] state file "${this.file}" is invalid (${error.message}); starting with empty state`)
      this.data = {}
    }
    return this.data
  }

  async persist(next) {
    await mkdir(path.dirname(this.file), { recursive: true })
    const temp = `${this.file}.${process.pid}.${Date.now()}.tmp`
    try {
      await writeFile(temp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
      await rename(temp, this.file)
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {})
      throw error
    }
  }

  async mutate(change) {
    const run = this.writeChain.then(async () => {
      await this.ensureLoaded()
      const draft = structuredClone(this.data)
      const result = await change(draft)
      await this.persist(draft)
      this.data = draft
      return result
    })
    this.writeChain = run.then(() => undefined, () => undefined)
    return run
  }

  /**
   * Read one key. Returns a clone so callers cannot mutate cached state.
   * @param {string} key top-level key.
   * @param {unknown} fallback value returned when the key is absent.
   */
  async get(key, fallback) {
    if (typeof key !== 'string' || key === '') throw new TypeError('ctx.state key must be a non-empty string')
    const data = await this.ensureLoaded()
    return Object.hasOwn(data, key) ? clone(data[key]) : clone(fallback)
  }

  /**
   * Set one key to a JSON-serializable value.
   * @param {string} key top-level key.
   * @param {unknown} value stored value.
   */
  async set(key, value) {
    if (typeof key !== 'string' || key === '') throw new TypeError('ctx.state key must be a non-empty string')
    if (value === undefined) throw new TypeError('ctx.state value must be JSON-serializable, not undefined')
    return this.mutate((draft) => {
      draft[key] = value
      return undefined
    })
  }

  /**
   * Delete one key. Returns whether the key existed.
   * @param {string} key top-level key.
   */
  async delete(key) {
    if (typeof key !== 'string' || key === '') throw new TypeError('ctx.state key must be a non-empty string')
    return this.mutate((draft) => {
      const existed = Object.hasOwn(draft, key)
      delete draft[key]
      return existed
    })
  }

  /**
   * Read-modify-write one key under the write lock.
   * @param {string} key top-level key.
   * @param {unknown} fallback value passed when the key is absent.
   * @param {(current: unknown) => unknown} updater synchronous function returning the next value.
   */
  async update(key, fallback, updater) {
    if (typeof key !== 'string' || key === '') throw new TypeError('ctx.state key must be a non-empty string')
    if (typeof updater !== 'function') throw new TypeError('ctx.state.update requires an updater function')
    return this.mutate(async (draft) => {
      const current = Object.hasOwn(draft, key) ? draft[key] : clone(fallback)
      const next = await updater(clone(current))
      if (next === undefined) throw new TypeError('ctx.state.update updater must return a value')
      draft[key] = next
      return clone(next)
    })
  }
}
