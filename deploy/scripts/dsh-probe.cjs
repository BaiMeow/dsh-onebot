#!/usr/bin/env node
'use strict'

// Kubernetes exec probe: verify DSH Web on loopback and, when POD_IP is set,
// that the Pod-address relay is accepting TCP connections.

const net = require('node:net')

function port() {
  const value = process.env.DSH_WEB_PORT || '3080'
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535) {
    throw new Error(`invalid DSH_WEB_PORT: ${value}`)
  }
  return Number(value)
}

async function probeHttp(value) {
  const response = await fetch(`http://127.0.0.1:${value}/`, {
    redirect: 'manual',
    signal: AbortSignal.timeout(2000),
  })
  if (response.status >= 500) throw new Error(`DSH Web returned HTTP ${response.status}`)
}

function probeTcp(host, value) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port: value })
    const timer = setTimeout(() => {
      socket.destroy(new Error('TCP connect timed out'))
    }, 2000)
    socket.once('connect', () => {
      clearTimeout(timer)
      socket.end()
      resolve()
    })
    socket.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

async function main() {
  const value = port()
  await probeHttp(value)
  if (process.env.POD_IP) await probeTcp(process.env.POD_IP, value)
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(`dsh-probe: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  },
)
