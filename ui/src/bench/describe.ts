import type { Frame } from '../../shared/can'
import { MPPT_ALLOCATION, decodeAllocation } from '../../shared/gateway'
import { toF } from './Side'
import {
  MOTOR_STATUS,
  ORION_CELL,
  ORION_LIMITS,
  ORION_PACK,
  PGN_BATTERY_STATUS,
  decodeBatteryStatus,
  decodeElconCommand,
  decodeElconStatus,
  decodeMotorStatus,
  decodeOrionCell,
  decodeOrionLimits,
  decodeOrionPack,
  n2kPgn,
  n2kSource,
  PGN_SYSTEM_TIME,
  decodeSystemTime,
  decodeElconInternal,
  decodeShoreVolts,
  ELCON_LINE_REGISTER,
  isElconCommand,
  isElconInternal,
  isElconStatus,
} from '../../shared/protocol'

const hex2 = (n: number) => `0x${n.toString(16).toUpperCase().padStart(2, '0')}`

export function describe(f: Omit<Frame, 't'>): { name: string; value: string } {
  if (!f.ext && f.id === MPPT_ALLOCATION) {
    return { name: 'MPPT allocation', value: decodeAllocation(f.data).map((s, i) => `${i + 1}:${s}`).join(' ') }
  }
  if (f.ext && isElconCommand(f.id)) {
    const c = decodeElconCommand(f.data)
    return { name: 'Orion → Elcon cmd', value: c ? `${c.maxV.toFixed(1)} V ${c.maxA.toFixed(1)} A ${c.stop ? 'stop' : 'charge'}` : 'bad' }
  }
  if (f.ext && isElconStatus(f.id)) {
    const s = decodeElconStatus(f.data)
    return { name: 'Elcon status', value: s ? `${s.v.toFixed(1)} V ${s.a.toFixed(1)} A flags 0x${s.flags.toString(16)}` : 'bad' }
  }
  if (f.ext && isElconInternal(f.id)) {
    const x = decodeElconInternal(f.data)
    const from = f.data[0] === 2 ? 'slave' : 'master'
    const reg = (r: number) => r.toString(16).toUpperCase()
    const value =
      x.kind === 'read' ? `read ${x.registers.map(reg).join(' ')}`
      : x.kind === 'value' ? `${reg(x.register)} = ${x.hi} ${x.lo}${x.register === ELCON_LINE_REGISTER ? ` (${decodeShoreVolts(f.data) || 'no'} V AC)` : ''}`
      : x.kind === 'mode' ? `mode ${reg(x.hi).padStart(4, '0')}${reg(x.lo).padStart(4, '0')}`
      : ''
    return { name: `Elcon internal (${from})`, value }
  }
  if (f.ext) {
    const pgn = n2kPgn(f.id)
    const name = `N2K ${pgn} src ${hex2(n2kSource(f.id))}`
    if (pgn === PGN_SYSTEM_TIME) {
      const ms = decodeSystemTime(f.data)
      return { name: `${name} system time`, value: ms == null ? 'n/a' : `${new Date(ms).toISOString().slice(0, 19).replace('T', ' ')} UTC` }
    }
    if (pgn === PGN_BATTERY_STATUS) {
      const b = decodeBatteryStatus(f.data)
      return { name: `${name} batt status`, value: b ? `${b.v.toFixed(2)} V ${b.a?.toFixed(1) ?? 'n/a'} A` : 'bad' }
    }
    return { name, value: '' }
  }
  if (f.id === ORION_PACK) {
    const p = decodeOrionPack(f.data)
    return { name: 'Orion pack', value: p ? `${p.packA.toFixed(1)} A ${p.packV.toFixed(1)} V ${p.soc}%` : 'bad checksum' }
  }
  if (f.id === ORION_LIMITS) {
    const l = decodeOrionLimits(f.data)
    return { name: 'Orion limits', value: l ? `DCL ${l.dcl} CCL ${l.ccl} ${toF(l.tLo).toFixed(0)}–${toF(l.tHi).toFixed(0)}°F` : 'bad checksum' }
  }
  if (f.id === ORION_CELL) {
    const c = decodeOrionCell(f.data)
    return { name: 'Orion cell', value: c ? `#${hex2(c.cell)} ${c.v.toFixed(4)} V` : 'bad checksum' }
  }
  if (f.id === MOTOR_STATUS) {
    const m = decodeMotorStatus(f.data)
    return { name: 'Motor DC bus', value: m ? `${m.a.toFixed(1)} A ${m.v.toFixed(2)} V` : 'bad' }
  }
  return { name: '?', value: '' }
}
