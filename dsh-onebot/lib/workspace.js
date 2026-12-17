/**
 * First-run workspace preparation. Scaffolding is intentionally conservative:
 * files are only copied when the bot part of the workspace does not exist yet,
 * so anything the DSH session later edits is never overwritten by the plugin.
 */

import { access, copyFile, mkdir, readdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TEMPLATE_ROOT = path.join(PACKAGE_ROOT, 'templates')

async function exists(target) {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

async function ensureDirectory(directory) {
  await mkdir(directory, { recursive: true })
}

/**
 * Ensure the workspace contains the handler directory, state directory, and
 * (on a fresh bot workspace) the BOT.md contract, AGENTS.md instructions, and
 * starter handlers.
 * @param {{ workspace: string, handlersDir: string, dataFile: string, botRoot: string, docsFile: string, scaffold: boolean }} config normalized config.
 * @param {{ info: Function, warn: Function }} logger plugin logger.
 */
export async function prepareWorkspace(config, logger) {
  // Remember whether the bot part of the workspace existed before any mkdir:
  // creating handlersDir first would otherwise make every fresh workspace look
  // like an existing one and skip the starter files.
  const hadBotRoot = await exists(config.botRoot)
  await ensureDirectory(config.handlersDir)
  await ensureDirectory(path.dirname(config.dataFile))
  if (!config.scaffold) return

  if (!await exists(config.docsFile)) {
    await ensureDirectory(config.botRoot)
    await copyFile(path.join(TEMPLATE_ROOT, 'bot', 'BOT.md'), config.docsFile)
    logger.info(`[onebot] created handler API guide at ${config.docsFile}`)
  }

  if (!hadBotRoot) {
    const existing = (await readdir(config.handlersDir)).filter((name) => name.endsWith('.mjs') && !name.startsWith('_'))
    if (existing.length === 0) {
      const templateDir = path.join(TEMPLATE_ROOT, 'bot', 'handlers')
      let entries = []
      try {
        entries = await readdir(templateDir, { withFileTypes: true })
      } catch {
        entries = []
      }
      let copied = 0
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.mjs')) continue
        await copyFile(path.join(templateDir, entry.name), path.join(config.handlersDir, entry.name))
        copied += 1
      }
      if (copied > 0) logger.info(`[onebot] created ${copied} starter handler(s) in ${config.handlersDir}`)
    }

    const agentsFile = path.join(config.workspace, 'AGENTS.md')
    const claudeFile = path.join(config.workspace, 'CLAUDE.md')
    if (!await exists(agentsFile) && !await exists(claudeFile)) {
      await copyFile(path.join(TEMPLATE_ROOT, 'AGENTS.md'), agentsFile)
      logger.info(`[onebot] created workspace instructions at ${agentsFile}`)
    }
  }
}
