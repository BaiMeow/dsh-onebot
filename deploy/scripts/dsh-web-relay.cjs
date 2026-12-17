#!/usr/bin/env node
'use strict'

// Raw TCP relay for DSH Web.
//
// DSH refuses to bind a wildcard Web address. Keep it on loopback and listen on
// one concrete Pod address instead. This relay does not terminate TLS and does
// not interpret HTTP: Host, Origin, cookies, launch tokens and WebSocket
// upgrades pass through unchanged.

const net = require('node:net')
const os = require('node:os')

function fail(message) {
  console.error(`dsh-web-relay: ${message}`)
  process.exit(1)
}

function selectAddress() {
  const requestedInterface = process.env.DSH_WEB_RELAY_INTERFACE
  const entries = Object.entries(os.networkInterfaces()).filter(([name]) => (
    requestedInterface === undefined || requestedInterface === '' || name === requestedInterface
  ))
  const addresses = entries.flatMap(([, rows]) => (rows || []).filter((row) => !row.internal))
  const ipv4 = addresses.filter((row) => (
    (row.family === 'IPv4' || row.family === 4)
    && net.isIP(row.address) === 4
    && row.address !== '0.0.0.0'
  ))
  const ipv6 = addresses.filter((row) => (
    (row.family === 'IPv6' || row.family === 6)
    && net.isIP(row.address) === 6
    && row.address !== '::'
    && row.address !== '::1'
    && !row.address.toLowerCase().startsWith('fe80:')
  ))
  const candidates = [...new Set((ipv4.length > 0 ? ipv4 : ipv6).map((row) => row.address))]
  if (candidates.length !== 1) {
    throw new Error(
      'expected one concrete container address; set POD_IP or DSH_WEB_RELAY_INTERFACE to select the network interface',
    )
  }
  return candidates[0]
}

function relayHost() {
  const explicit = process.env.POD_IP || process.env.DSH_WEB_RELAY_HOST
  if (explicit === undefined || explicit === '') return selectAddress()
  if (net.isIP(explicit) === 0) throw new Error(`POD_IP/DSH_WEB_RELAY_HOST is not an IP address: ${explicit}`)
  return explicit
}

function relayPort() {
  const value = process.argv[2] ?? process.env.DSH_WEB_PORT ?? '3080'
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535) {
    throw new Error(`invalid Web port: ${value}`)
  }
  return Number(value)
}

function main() {
  const host = relayHost()
  const port = relayPort()
  // Only IPv4 loopback is used by the DSH Web profile's default listener.
  const targetHost = '127.0.0.1'
  const sockets = new Set()
  const server = net.createServer({ allowHalfOpen: true }, (client) => {
    const upstream = net.connect({ host: targetHost, port, allowHalfOpen: true })
    sockets.add(client)
    sockets.add(upstream)
    const destroyPair = () => {
      client.destroy()
      upstream.destroy()
    }
    client.once('close', () => {
      sockets.delete(client)
      upstream.destroy()
    })
    upstream.once('close', () => {
      sockets.delete(upstream)
      client.destroy()
    })
    client.on('error', destroyPair)
    upstream.on('error', destroyPair)
    client.pipe(upstream)
    upstream.pipe(client)
  })
  server.on('error', (error) => fail(`server error: ${error.message}`))
  server.listen({ host, port }, () => {
    const address = server.address()
    const shown = address && typeof address === 'object' ? `${address.address}:${address.port}` : `${host}:${port}`
    console.log(`dsh-web-relay: ${shown} -> ${targetHost}:${port}`)
  })
}

try {
  main()
} catch (error) {
  fail(error instanceof Error ? error.message : String(error))
}
