import { useSyncExternalStore } from 'react'
import type { BusName } from '../../shared/bus'
import { sideBuses } from '../../shared/gateway'
import { onGatewayFrames } from '../bus'
import { EtaHold } from './etaHold'
import { emptyRaw, ingest, read, type Currents, type Live, type Raw } from './sideState'
import { StepFilter } from './stepFilter'

export type { Currents }

export type SideReading = { online: false } | (Live & { smooth: Currents; etaNetA: number | null })

export type SocAnchorState = {
  soc: number | null
  bmsSoc: number | null
}

const SOC_SAVE_INTERVAL_MS = 30_000
const SOC_SAVE_MIN_DELTA = 0.1
const HZ = 10

function loadSavedSoc(side: BusName): number | null {
  try {
    const raw = localStorage.getItem(`vcu.soc.${side}`)
    if (raw == null) return null
    const v = Number(raw)
    return Number.isFinite(v) && v >= 0 && v <= 100 ? v : null
  } catch {
    return null
  }
}

function saveSocValue(side: BusName, soc: number) {
  try {
    localStorage.setItem(`vcu.soc.${side}`, soc.toFixed(2))
  } catch {}
}

function loadAnchorToken(side: BusName): string | null {
  try {
    return localStorage.getItem(`vcu.socAnchor.${side}`)
  } catch {
    return null
  }
}

function parseAnchorToken(token: string | null): number | null {
  if (!token) return null
  const idx = token.indexOf(':')
  if (idx < 0) return null
  const v = Number(token.slice(idx + 1))
  return Number.isFinite(v) && v >= 0 && v <= 100 ? v : null
}

type SideChannel = {
  raw: Raw
  reading: SideReading
  anchor: SocAnchorState
  listeners: Set<() => void>
  lastSaved: { soc: number; at: number } | null
  lastAnchorToken: string | null
  notify: () => void
  applyAnchor: (soc: number, broadcast: boolean) => void
}

const channels: Partial<Record<BusName, SideChannel>> = {}

function getChannel(side: BusName): SideChannel {
  const existing = channels[side]
  if (existing) return existing

  const raw = emptyRaw(side)
  const restored = loadSavedSoc(side)
  if (restored != null) raw.socEst.reset(restored)

  const filters = {
    solarA: new StepFilter(),
    chargerA: new StepFilter(),
    propulsionA: new StepFilter(),
    houseA: new StepFilter(),
    heaterA: new StepFilter(),
    inverterA: new StepFilter(),
  }
  const etaHold = new EtaHold()
  const listeners = new Set<() => void>()

  const channel: SideChannel = {
    raw,
    reading: { online: false },
    anchor: { soc: raw.socEst.soc(), bmsSoc: raw.socEst.bmsSoc() },
    listeners,
    lastSaved: restored != null ? { soc: restored, at: performance.now() } : null,
    lastAnchorToken: loadAnchorToken(side),
    notify() {
      listeners.forEach((l) => l())
    },
    applyAnchor(soc: number, broadcast: boolean) {
      const clamped = Math.min(100, Math.max(0, soc))
      raw.socEst.reset(clamped)
      const now = performance.now()
      channel.lastSaved = { soc: clamped, at: now }
      saveSocValue(side, clamped)
      if (broadcast) {
        const token = `${Date.now()}:${clamped.toFixed(2)}`
        channel.lastAnchorToken = token
        try {
          localStorage.setItem(`vcu.socAnchor.${side}`, token)
        } catch {}
      }
      channel.anchor = { soc: raw.socEst.soc(), bmsSoc: raw.socEst.bmsSoc() }
      if (channel.reading.online) {
        channel.reading = { ...channel.reading, soc: clamped, socAh: 0 }
      }
      channel.notify()
    },
  }

  const buses = sideBuses(side)
  onGatewayFrames((frames) => {
    const at = performance.now()
    for (const f of frames) if (buses.has(f.bus)) ingest(raw, f, at)
  })

  // Sync manual SOC anchors written by Slint or another tab
  const anchorKey = `vcu.socAnchor.${side}`
  addEventListener('storage', (e) => {
    if (e.key !== anchorKey) return
    const token = loadAnchorToken(side)
    if (!token || token === channel.lastAnchorToken) return
    channel.lastAnchorToken = token
    const soc = parseAnchorToken(token)
    if (soc != null) channel.applyAnchor(soc, false)
  })

  setInterval(() => {
    const now = performance.now()
    const r = read(raw, now)
    if (!r.online) {
      Object.values(filters).forEach((f) => f.clear())
      etaHold.clear()
      channel.reading = r
    } else {
      const smooth: Currents = {
        solarA: filters.solarA.push(now, r.solarA),
        chargerA: filters.chargerA.push(now, r.chargerA),
        propulsionA: filters.propulsionA.push(now, r.propulsionA),
        houseA: filters.houseA.push(now, r.houseA) ?? r.houseA,
        heaterA: filters.heaterA.push(now, r.heaterA),
        inverterA: filters.inverterA.push(now, r.inverterA),
      }
      const smoothNetA = (smooth.solarA ?? 0) + (smooth.chargerA ?? 0) - (smooth.propulsionA ?? 0) - smooth.houseA
      channel.reading = { ...r, smooth, etaNetA: etaHold.push(now, smoothNetA) }
    }

    const est = raw.socEst.soc()
    const bms = raw.socEst.bmsSoc()
    if (channel.anchor.soc !== est || channel.anchor.bmsSoc !== bms) {
      channel.anchor = { soc: est, bmsSoc: bms }
    }

    if (est != null) {
      const shouldSave =
        channel.lastSaved == null ||
        (Math.abs(est - channel.lastSaved.soc) >= SOC_SAVE_MIN_DELTA && now - channel.lastSaved.at >= SOC_SAVE_INTERVAL_MS)
      if (shouldSave) {
        channel.lastSaved = { soc: est, at: now }
        saveSocValue(side, est)
      }
    }

    channel.notify()
  }, 1000 / HZ)

  channels[side] = channel
  return channel
}

// One side's reading, from the gateway buses that concern it (GATEWAY.md).
// Backed by a shared per-side channel so switching views never drops frames
// or resets the coulomb counter.
export function useSide(side: BusName): SideReading {
  const channel = getChannel(side)
  return useSyncExternalStore(
    (l) => {
      channel.listeners.add(l)
      return () => channel.listeners.delete(l)
    },
    () => channel.reading,
  )
}

export function useSocAnchor(side: BusName): SocAnchorState {
  const channel = getChannel(side)
  return useSyncExternalStore(
    (l) => {
      channel.listeners.add(l)
      return () => channel.listeners.delete(l)
    },
    () => channel.anchor,
  )
}

export function stepSideSoc(side: BusName, delta: number) {
  const channel = getChannel(side)
  const cur = channel.raw.socEst.soc()
  if (cur == null) return
  channel.applyAnchor(Math.round(cur) + delta, true)
}

export function setSideSoc(side: BusName, soc: number) {
  getChannel(side).applyAnchor(soc, true)
}

export function syncSideSocToBms(side: BusName) {
  const channel = getChannel(side)
  const bms = channel.raw.socEst.bmsSoc()
  if (bms == null) return
  channel.applyAnchor(bms, true)
}
