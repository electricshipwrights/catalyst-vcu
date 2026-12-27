import http from 'node:http'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { WebSocket, WebSocketServer } from 'ws'
import type { WireFrame } from '../../shared/can'
import {
  BUSES,
  BUS_IFACE,
  type BusName,
  type BusStatus,
  type ClientMsg,
  type GatewaySource,
  type ServerMsg,
  type ServerStatus,
  type SourceKind,
} from '../../shared/bus'
import { Gateway } from '../../server/gateway'
import { RouterSource, UdpOut } from '../../server/router'
import type { BatterySim } from '../../server/sim'
import { allocationOf, applySimMsg, makeSims, packetFrames } from '../../server/simBench'
import { CandumpSource, ReplaySource, type Source } from '../../server/sources'

// __dirname is <bundle>/app at runtime (bundled as CJS by package-win10.mjs)
const root = __dirname
const distDir = path.join(root, 'dist')
const LOG_DIRS = [path.join(root, 'logs'), path.resolve(root, '..')]

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.ttf': 'font/ttf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
}

function listLogs(): string[] {
  return LOG_DIRS.filter(existsSync).flatMap((dir) =>
    readdirSync(dir)
      .filter((f) => /\.(txt|log|slcan)(\.gz)?$/i.test(f))
      .map((f) => path.relative(root, path.join(dir, f))),
  )
}

const gateway = new Gateway()
const sims = makeSims()

class Bus {
  source: SourceKind = 'sim'
  external: Source | null = null
  fps = 0
  private count = 0

  constructor(
    readonly name: BusName,
    readonly sim: BatterySim,
  ) {
    this.sim.run((f) => {
      if (this.source === 'sim') this.push(f)
    })
    setInterval(() => {
      this.fps = this.count
      this.count = 0
    }, 1000)
  }

  push = (f: WireFrame) => {
    gateway.push(this.name, f)
    this.count++
  }

  use(kind: SourceKind, external: Source | null = null) {
    this.external?.stop()
    this.external = external
    this.source = kind
    external?.start(this.push)
  }

  status(): BusStatus {
    return { bus: this.name, source: this.source, fps: this.fps, sim: this.sim.truth(), ...this.external?.status() }
  }
}

const buses = Object.fromEntries(BUSES.map((b) => [b, new Bus(b, sims[b])])) as Record<BusName, Bus>

function useSpec(bus: Bus, spec: string) {
  const [kind, arg] = spec.split(/:(.*)/s)
  if (kind === 'sim' || kind === 'off') bus.use(kind)
  else if (kind === 'replay' && arg) bus.use('replay', new ReplaySource(path.resolve(arg)))
  else if (kind === 'candump') bus.use('candump', new CandumpSource(arg || BUS_IFACE[bus.name]))
  else throw new Error(`unknown source "${spec}" (sim | off | replay:<file> | candump[:iface])`)
}

let gatewaySource: GatewaySource = 'sim'
const router = new RouterSource()
let udpOut: UdpOut | null = null
const counts = new Map<number, number>()
let fps: Record<number, number> = {}

function useGateway(source: GatewaySource) {
  if (source === gatewaySource) return
  gatewaySource = source
  if (source === 'router') router.start(forward)
  else router.stop()
}

let httpPort = Number(process.env.BUS_PORT ?? 5190)
let openBrowser = false
let openQuery = ''

for (const arg of process.argv.slice(2)) {
  const m = /^--(port|stbd)=(.+)$/.exec(arg)
  if (m) useSpec(buses[m[1] as BusName], m[2])
  else if (arg === '--gateway=router') useGateway('router')
  else if (arg === '--gateway=sim') useGateway('sim')
  else if (arg === '--open') openBrowser = true
  else if (arg === '--display') openQuery = '?display'
  else {
    const udp = /^--udp(?:=(.+))?$/.exec(arg)
    if (udp) udpOut = new UdpOut(udp[1] ?? '255.255.255.255')
    const hp = /^--http-port=(\d+)$/.exec(arg)
    if (hp) httpPort = Number(hp[1])
  }
}

const server = http.createServer((req, res) => {
  const reqUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
  let rel = decodeURIComponent(reqUrl.pathname)
  if (rel === '/') rel = '/index.html'

  let filePath = path.resolve(distDir, '.' + rel)
  if (!filePath.startsWith(distDir + path.sep) && filePath !== distDir) {
    res.writeHead(403, { 'Content-Type': 'text/plain' })
    res.end('Forbidden')
    return
  }

  if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
    if (!path.extname(rel)) {
      filePath = path.join(distDir, 'index.html')
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain' })
      res.end('Not found')
      return
    }
  }

  try {
    const ext = path.extname(filePath).toLowerCase()
    const body = readFileSync(filePath)
    res.writeHead(200, {
      'Content-Type': MIME[ext] ?? 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600',
    })
    res.end(body)
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'text/plain' })
    res.end(String(e))
  }
})

const wss = new WebSocketServer({ server, path: '/bus' })

function broadcast(msg: ServerMsg) {
  const s = JSON.stringify(msg)
  for (const c of wss.clients) if (c.readyState === WebSocket.OPEN) c.send(s)
}

function forward(bus: number, packet: Uint8Array) {
  counts.set(bus, (counts.get(bus) ?? 0) + packetFrames(packet))
  const msg = new Uint8Array(1 + packet.length)
  msg[0] = bus
  msg.set(packet, 1)
  for (const c of wss.clients) if (c.readyState === WebSocket.OPEN) c.send(msg)
}

setInterval(() => {
  fps = Object.fromEntries(counts)
  counts.clear()
}, 1000)

const statusMsg = (): ServerStatus => ({
  type: 'status',
  buses: BUSES.map((b) => buses[b].status()),
  gateway: { source: gatewaySource, fps, router: router.from, udpOut: udpOut?.address ?? null, local: false },
  logs: listLogs(),
  speed: buses.port.sim.speed,
  inlet: buses.port.sim.inlet,
})

function handle(msg: ClientMsg) {
  if (msg.type === 'gateway') return useGateway(msg.source)
  if (applySimMsg(sims, gateway, msg) || (msg.type !== 'tx' && msg.type !== 'source')) return
  const bus = buses[msg.bus]
  if (!bus) return
  if (msg.type === 'tx') msg.frames.forEach(bus.push)
  else if (msg.source === 'replay') {
    if (!listLogs().includes(msg.file)) return
    const file = path.join(root, msg.file)
    if (bus.external instanceof ReplaySource && bus.external.file === file) bus.external.speed = msg.speed
    else bus.use('replay', new ReplaySource(file, msg.speed))
  } else bus.use(msg.source)
}

wss.on('connection', (ws) => {
  ws.send(JSON.stringify(statusMsg()))
  ws.on('message', (raw) => {
    try {
      handle(JSON.parse(raw.toString()))
    } catch (e) {
      console.error('bad client message', e)
    }
  })
})

setInterval(() => {
  for (const { bus, packet } of gateway.flush()) {
    if (gatewaySource !== 'sim') continue
    forward(bus, packet)
    udpOut?.send(bus, packet)
  }
}, 20)

setInterval(() => {
  gateway.allocation(allocationOf(sims))
  gateway.time(sims.port.clock())
}, 1000)

setInterval(() => broadcast(statusMsg()), 250)

server.listen(httpPort, () => {
  const url = `http://localhost:${httpPort}/${openQuery}`
  console.log(`VCU Display Bench running at ${url}`)
  console.log(`WebSocket: ws://localhost:${httpPort}/bus`)
  console.log(`Gateway mode: ${gatewaySource}${gatewaySource === 'router' ? ' (listening on UDP 20001-20006)' : ''}`)
  if (udpOut) console.log(`UDP broadcast out: ${udpOut.address}:20001-20006`)
  console.log('Press Ctrl+C to stop.')

  if (openBrowser) {
    try {
      if (process.platform === 'win32') {
        spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref()
      } else if (process.platform === 'darwin') {
        spawn('open', [url], { detached: true, stdio: 'ignore' }).unref()
      } else {
        spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref()
      }
    } catch {
      // ignore browser launch failure
    }
  }
})
