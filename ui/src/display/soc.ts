// Coulomb-counting SOC estimator for one 16S LiFePO₄ battery pack, mirroring
// app/core/src/soc.rs.
//
// Integrates the Orion BMS's pack current (packA: positive = discharge,
// negative = charge) over time using trapezoidal integration, with two
// physics-based drift guards:
//   1. Full-charge auto-anchor: packV >= 54.6 V (3.4125 V/cell, just under the
//      BMS's 55.0 V absorption setpoint) with tapered current (-5.5..+1.0 A)
//      sustained for 5 minutes anchors SOC to 100% and zeroes netAh.
//   2. Rested OCV knee correction: after 30 continuous minutes at rest
//      (|packA| <= 3 A), if the smoothed pack voltage lies outside the flat
//      51.2–54.0 V plateau, gently blends SOC toward the 16S LiFePO₄ OCV curve
//      (tau = 10 min). The flat plateau is never touched.

import { CAPACITY_AH } from './power'

// LiFePO₄ coulombic efficiency applied to charging current (discharge = 1.0)
export const CHARGE_EFFICIENCY = 0.995

// Dropouts longer than this skip integration and reset hold timers.
export const MAX_DT_MS = 5000

// Full-charge auto-anchor thresholds (16S LiFePO₄, BMS commands 55.0 V to Elcon)
export const FULL_CHARGE_V = 54.6 // 3.4125 V/cell
export const FULL_TAIL_A = 5.5 // C/200 tail current on 1,100 Ah
export const FULL_IDLE_A = 1.0 // allows minor house draw right as charger tapers off
export const FULL_HOLD_MS = 300_000 // 5 minutes continuous hold
export const FULL_REARM_SOC = 99.0 // must drop below 99% before auto-anchoring again

// Rested OCV knee correction thresholds (16S LiFePO₄)
export const REST_CURRENT_A = 3.0 // |packA| <= 3 A (< C/350)
export const REST_HOLD_MS = 1_800_000 // 30 minutes continuous rest
export const REST_V_TAU_MS = 60_000 // 1 minute voltage EMA during rest
export const KNEE_TAU_MS = 600_000 // 10 minute blend time constant on knees
export const KNEE_DEADBAND_PCT = 1.0 // ignore < 1% differences

// 16S LiFePO₄ rested OCV lower knee (<= 51.2 V, <= 3.20 V/cell)
const LOWER_KNEE: readonly [number, number][] = [
  [44.8, 0.0], // 2.800 V/cell
  [48.0, 2.0], // 3.000 V/cell
  [49.6, 5.0], // 3.100 V/cell
  [50.6, 10.0], // 3.1625 V/cell
  [51.2, 15.0], // 3.200 V/cell
]

// 16S LiFePO₄ rested OCV upper knee (>= 54.0 V, >= 3.375 V/cell)
const UPPER_KNEE: readonly [number, number][] = [
  [54.0, 97.0], // 3.375 V/cell
  [54.4, 99.0], // 3.400 V/cell
  [54.8, 100.0], // 3.425 V/cell
]

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x))

function interpTable(table: readonly [number, number][], v: number): number {
  if (v <= table[0][0]) return table[0][1]
  const last = table[table.length - 1]
  if (v >= last[0]) return last[1]
  for (let i = 1; i < table.length; i++) {
    const [v0, s0] = table[i - 1]
    const [v1, s1] = table[i]
    if (v <= v1) return s0 + ((s1 - s0) * (v - v0)) / (v1 - v0)
  }
  return last[1]
}

// Rested 16S LiFePO₄ OCV-to-SOC lookup on the steep knees only.
// Returns null anywhere inside the flat 51.2–54.0 V plateau.
export function ocvKneeSoc(packV: number): number | null {
  if (packV <= LOWER_KNEE[LOWER_KNEE.length - 1][0]) return interpTable(LOWER_KNEE, packV)
  if (packV >= UPPER_KNEE[0][0]) return interpTable(UPPER_KNEE, packV)
  return null
}

export class SocEstimator {
  private capacityAh: number
  private chargeEfficiency: number
  private est: number | null = null
  // Cumulative Ah discharged since seed/reset (+ discharged, − charged)
  private net = 0
  private lastAt: number | null = null
  private lastA: number | null = null
  private pendingZero = false
  private bms: number | null = null
  private fullHoldMs = 0
  private fullAnchored = false
  private restMs = 0
  private restV: number | null = null

  constructor(capacityAh = CAPACITY_AH, chargeEfficiency = CHARGE_EFFICIENCY) {
    this.capacityAh = Math.max(1, capacityAh)
    this.chargeEfficiency = clamp(chargeEfficiency, 0, 1)
  }

  // Feed one valid OrionPack sample (packA: positive = discharge).
  // Returns the updated SOC estimate in 0..100.
  update(packA: number, packV: number, bmsSoc: number, atMs: number): number {
    const bms = clamp(bmsSoc, 0, 100)
    this.bms = bms

    if (this.est == null) {
      // Guard against seeding from a single-frame 0.0% BMS glitch
      if (bms <= 0 && !this.pendingZero) {
        this.pendingZero = true
        this.lastAt = atMs
        this.lastA = packA
        return 0
      }
      this.pendingZero = false
      this.est = bms
      this.net = 0
      this.fullAnchored = bms >= FULL_REARM_SOC
      this.lastAt = atMs
      this.lastA = packA
      return bms
    }

    let soc = this.est
    if (this.lastAt != null && this.lastA != null) {
      const dtMs = atMs - this.lastAt
      if (dtMs > 0 && dtMs <= MAX_DT_MS) {
        // 1. Trapezoidal coulomb counting
        const avgA = (this.lastA + packA) * 0.5
        const rawAh = avgA * (dtMs / 3_600_000)
        // Charge efficiency reduces the net charge stored when current is negative
        const effectiveAh = rawAh < 0 ? rawAh * this.chargeEfficiency : rawAh
        this.net += effectiveAh
        soc = clamp(soc - (effectiveAh / this.capacityAh) * 100, 0, 100)

        // 2. Full-charge auto-anchor (54.6+ V with tapered current for 5 min)
        if (soc < FULL_REARM_SOC) this.fullAnchored = false
        if (packV >= FULL_CHARGE_V && packA >= -FULL_TAIL_A && packA <= FULL_IDLE_A) {
          this.fullHoldMs += dtMs
          if (this.fullHoldMs >= FULL_HOLD_MS && !this.fullAnchored) {
            soc = 100
            this.net = 0
            this.fullAnchored = true
          }
        } else {
          this.fullHoldMs = 0
        }

        // 3. Rested OCV knee correction (outside flat 51.2–54.0 V plateau)
        if (Math.abs(packA) <= REST_CURRENT_A) {
          this.restMs += dtMs
          const alphaV = 1 - Math.exp(-dtMs / REST_V_TAU_MS)
          const smoothV = this.restV != null ? this.restV + alphaV * (packV - this.restV) : packV
          this.restV = smoothV

          if (this.restMs >= REST_HOLD_MS) {
            const target = ocvKneeSoc(smoothV)
            if (target != null) {
              const err = target - soc
              if (Math.abs(err) > KNEE_DEADBAND_PCT) {
                const alpha = 1 - Math.exp(-dtMs / KNEE_TAU_MS)
                soc = clamp(soc + alpha * err, 0, 100)
              }
            }
          }
        } else {
          this.restMs = 0
          this.restV = null
        }

        this.est = soc
      } else if (dtMs > MAX_DT_MS) {
        this.fullHoldMs = 0
        this.restMs = 0
        this.restV = null
      }
      if (dtMs >= 0) {
        this.lastAt = atMs
        this.lastA = packA
      }
    } else {
      this.lastAt = atMs
      this.lastA = packA
    }

    return soc
  }

  // Explicitly re-anchor the estimated SOC (e.g., after a full charge or
  // loading a persisted value) and reset the cumulative Ah counter and hold timers.
  reset(soc: number) {
    const clamped = clamp(soc, 0, 100)
    this.est = clamped
    this.net = 0
    this.pendingZero = false
    this.fullHoldMs = 0
    this.fullAnchored = clamped >= FULL_REARM_SOC
    this.restMs = 0
    this.restV = null
  }

  clear() {
    this.est = null
    this.net = 0
    this.lastAt = null
    this.lastA = null
    this.pendingZero = false
    this.bms = null
    this.fullHoldMs = 0
    this.fullAnchored = false
    this.restMs = 0
    this.restV = null
  }

  soc(): number | null {
    return this.est
  }

  netAh(): number {
    return this.net
  }

  bmsSoc(): number | null {
    return this.bms
  }

  driftPct(): number | null {
    return this.est != null && this.bms != null ? this.est - this.bms : null
  }
}
