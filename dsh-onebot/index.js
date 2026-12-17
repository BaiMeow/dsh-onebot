/**
 * DSH OneBot v11 self-programming bot plugin.
 *
 * Incoming chat messages run through workspace-owned handler modules first.
 * A message with no matching handler, or a handler that throws, falls back to
 * a persistent DSH session whose cwd is the same workspace, so the session can
 * answer the user and also edit or add handler code for the next message.
 *
 * The plugin's Config fields used by the Settings page are volatile. A settings
 * write therefore updates this Host plugin in place: behavior/allowlist/LLM
 * changes are applied to the running runtime, while connection and workspace
 * changes rebuild that runtime (and reconnect the OneBot transport).
 */

import { normalizeConfig } from './lib/config.js'
import { createRuntime } from './lib/runtime.js'

export const name = 'onebot'
export const inject = ['sessionController', 'agents']
export { Config } from './lib/schema.js'

const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

function isVolatileRef(value) {
  return value !== null && typeof value === 'object'
    && typeof value.get === 'function'
    && VOLATILE_WRITE in value
}

/**
 * Cordis hands volatile Config fields to `apply` as stable references. Read one
 * plain snapshot for normalizeConfig(); structural objects are `.volatile()` as
 * a whole, so one shallow pass is enough.
 * @param {Record<string, any>} source raw plugin config.
 */
function readConfigSource(source) {
  const result = {}
  for (const [key, value] of Object.entries(source ?? {})) {
    result[key] = isVolatileRef(value) ? value.get() : value
  }
  return result
}

function structuralSignature(config) {
  return JSON.stringify([config.workspace, config.handlersDir, config.dataFile, config.onebot])
}

/**
 * Mount the OneBot bridge in the Host process.
 * @param {any} ctx Cordis plugin context.
 * @param {Record<string, any>} rawConfig plugin row config (volatile fields are references).
 */
export function apply(ctx, rawConfig) {
  const logger = ctx.logger
  const source = rawConfig ?? {}

  const readConfig = () => normalizeConfig(readConfigSource(source))
  let currentConfig
  try {
    currentConfig = readConfig()
  } catch (error) {
    logger.error(`[onebot] invalid plugin configuration: ${error?.message ?? error}`)
    throw error
  }
  if (!currentConfig.enabled) return

  // This plugin ships its own page; suppress a generic schema-generated page.
  ctx.inject(['settings'], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber), 'dsh-onebot: settings presentation')
  })

  let disposed = false
  let runtime
  let reloadQueued = false
  let reloadChain = Promise.resolve()

  function startRuntime(config) {
    const next = createRuntime({ ctx, config, logger })
    runtime = next
    void next.start().catch((error) => {
      logger.error(`[onebot] runtime start failed: ${error?.stack ?? error}`)
    })
    return next
  }

  async function reconcileOnce() {
    if (disposed) return
    let next
    try {
      next = readConfig()
    } catch (error) {
      logger.error(`[onebot] configuration reload rejected: ${error?.message ?? error}`)
      return
    }
    if (!next.enabled) {
      if (runtime !== undefined) {
        const old = runtime
        runtime = undefined
        await old.stop()
      }
      return
    }
    if (runtime === undefined) {
      startRuntime(next)
      return
    }

    const previous = runtime.config
    if (structuralSignature(previous) !== structuralSignature(next)) {
      const old = runtime
      runtime = undefined
      await old.stop()
      if (disposed) return
      startRuntime(next)
      logger.info('[onebot] configuration changed connection/workspace settings; runtime restarted')
      return
    }
    if (JSON.stringify(previous) !== JSON.stringify(next)) {
      runtime.updateConfig(next)
      logger.info('[onebot] configuration reloaded')
    }
  }

  function scheduleReload() {
    if (disposed || reloadQueued) return
    reloadQueued = true
    reloadChain = reloadChain.then(async () => {
      reloadQueued = false
      if (disposed) return
      await reconcileOnce()
    }).catch((error) => {
      logger.error(`[onebot] configuration reload failed: ${error?.stack ?? error}`)
    })
  }

  ctx.effect(() => {
    startRuntime(currentConfig)
    const offBoot = ctx.on('app-boot/config-reload', () => { scheduleReload() })
    // Settings writes also announce their namespace directly; this covers a
    // volatile update even when another composition path does not emit the
    // profile-reload event.
    const offSettings = ctx.on('settings/document-updated', (namespace) => {
      if (namespace === 'onebot') scheduleReload()
    })

    return async () => {
      disposed = true
      reloadQueued = false
      if (typeof offBoot === 'function') offBoot()
      if (typeof offSettings === 'function') offSettings()
      const old = runtime
      runtime = undefined
      // Cordis awaits async effect cleanups. Waiting here releases the reverse
      // WebSocket port before a recomposed plugin instance starts its own
      // runtime on the same settings.
      if (old !== undefined) await old.stop()
    }
  }, 'dsh-onebot: runtime')
}
