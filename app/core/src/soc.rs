//! Coulomb-counting SOC estimator for one 16S LiFePO₄ battery pack.
//!
//! Integrates the Orion BMS's pack current (`pack_a`, positive = discharge,
//! negative = charge) over time using trapezoidal integration. Seeds from a
//! persisted SOC or the first plausible BMS reading (ignoring a single-frame
//! `0.0%` glitch on startup), then tracks SOC by coulomb counting with two
//! physics-based drift guards:
//!
//! 1. **Full-charge auto-anchor**: when pack voltage holds near the BMS's
//!    55.0 V absorption setpoint (`>= 54.6 V`, 3.4125 V/cell) with tapered
//!    charging current (`-5.5 A ..= +1.0 A`, ≤ C/200 tail on 1,100 Ah) for
//!    5 continuous minutes, anchors SOC to `100%` and zeroes `net_ah`.
//! 2. **Rested OCV knee correction**: after 30 continuous minutes at rest
//!    (`|pack_a| <= 3 A`), if the smoothed pack voltage lies outside the flat
//!    LiFePO₄ plateau (`<= 51.2 V` lower knee or `>= 54.0 V` upper knee),
//!    gently blends SOC toward the rested 16S LiFePO₄ OCV curve (`τ = 10 min`).
//!    The flat 51.2–54.0 V plateau is never touched.

use crate::power::CAPACITY_AH;

/// LiFePO₄ coulombic efficiency applied to charging current (discharge = 1.0).
pub const CHARGE_EFFICIENCY: f64 = 0.995;

/// Dropouts longer than this skip integration and reset hold timers instead of
/// assuming the last current/voltage held across the gap. Matches `DEVICE_STALE_MS`.
pub const MAX_DT_MS: f64 = 5000.0;

/// Full-charge auto-anchor thresholds (16S LiFePO₄, BMS commands 55.0 V to Elcon).
pub const FULL_CHARGE_V: f64 = 54.6; // 3.4125 V/cell
pub const FULL_TAIL_A: f64 = 5.5; // C/200 tail current on 1,100 Ah
pub const FULL_IDLE_A: f64 = 1.0; // allows minor house draw right as charger tapers off
pub const FULL_HOLD_MS: f64 = 300_000.0; // 5 minutes continuous hold
pub const FULL_REARM_SOC: f64 = 99.0; // must drop below 99% before auto-anchoring again

/// Rested OCV knee correction thresholds (16S LiFePO₄).
pub const REST_CURRENT_A: f64 = 3.0; // |pack_a| <= 3 A (< C/350)
pub const REST_HOLD_MS: f64 = 1_800_000.0; // 30 minutes continuous rest
pub const REST_V_TAU_MS: f64 = 60_000.0; // 1 minute voltage EMA during rest
pub const KNEE_TAU_MS: f64 = 600_000.0; // 10 minute blend time constant on knees
pub const KNEE_DEADBAND_PCT: f64 = 1.0; // ignore < 1% differences

/// 16S LiFePO₄ rested OCV lower knee (`<= 51.2 V`, ≤ 3.20 V/cell).
const LOWER_KNEE: [(f64, f64); 5] = [
    (44.8, 0.0),  // 2.800 V/cell
    (48.0, 2.0),  // 3.000 V/cell
    (49.6, 5.0),  // 3.100 V/cell
    (50.6, 10.0), // 3.1625 V/cell
    (51.2, 15.0), // 3.200 V/cell
];

/// 16S LiFePO₄ rested OCV upper knee (`>= 54.0 V`, ≥ 3.375 V/cell).
const UPPER_KNEE: [(f64, f64); 3] = [
    (54.0, 97.0),  // 3.375 V/cell
    (54.4, 99.0),  // 3.400 V/cell
    (54.8, 100.0), // 3.425 V/cell
];

fn interp_table(table: &[(f64, f64)], v: f64) -> f64 {
    if v <= table[0].0 {
        return table[0].1;
    }
    let last = table[table.len() - 1];
    if v >= last.0 {
        return last.1;
    }
    for w in table.windows(2) {
        let ((v0, s0), (v1, s1)) = (w[0], w[1]);
        if v <= v1 {
            return s0 + (s1 - s0) * (v - v0) / (v1 - v0);
        }
    }
    last.1
}

/// Rested 16S LiFePO₄ OCV-to-SOC lookup on the steep knees only.
/// Returns `None` anywhere inside the flat 51.2–54.0 V plateau.
pub fn ocv_knee_soc(pack_v: f64) -> Option<f64> {
    if pack_v <= LOWER_KNEE[LOWER_KNEE.len() - 1].0 {
        Some(interp_table(&LOWER_KNEE, pack_v))
    } else if pack_v >= UPPER_KNEE[0].0 {
        Some(interp_table(&UPPER_KNEE, pack_v))
    } else {
        None
    }
}

#[derive(Clone, Debug)]
pub struct SocEstimator {
    capacity_ah: f64,
    charge_efficiency: f64,
    soc: Option<f64>,
    /// Cumulative Ah discharged since seed/reset (+ discharged, − charged).
    net_ah: f64,
    last_at: Option<f64>,
    last_a: Option<f64>,
    pending_zero: bool,
    bms_soc: Option<f64>,
    /// Continuous ms spent meeting full-charge criteria.
    full_hold_ms: f64,
    /// Prevents repeatedly firing full-charge anchor while sitting full.
    full_anchored: bool,
    /// Continuous ms spent at rest (`|pack_a| <= REST_CURRENT_A`).
    rest_ms: f64,
    /// Smoothed pack voltage during rest (rejects short sensor spikes).
    rest_v: Option<f64>,
}

impl Default for SocEstimator {
    fn default() -> Self {
        Self::new(CAPACITY_AH)
    }
}

impl SocEstimator {
    pub fn new(capacity_ah: f64) -> Self {
        Self {
            capacity_ah: capacity_ah.max(1.0),
            charge_efficiency: CHARGE_EFFICIENCY,
            soc: None,
            net_ah: 0.0,
            last_at: None,
            last_a: None,
            pending_zero: false,
            bms_soc: None,
            full_hold_ms: 0.0,
            full_anchored: false,
            rest_ms: 0.0,
            rest_v: None,
        }
    }

    /// Override the charging coulombic efficiency (clamped to `0.0..=1.0`).
    pub fn with_charge_efficiency(mut self, efficiency: f64) -> Self {
        self.charge_efficiency = efficiency.clamp(0.0, 1.0);
        self
    }

    /// Feed one valid `OrionPack` sample (`pack_a`: positive = discharge).
    /// Returns the updated SOC estimate in `0.0..=100.0`.
    pub fn update(&mut self, pack_a: f64, pack_v: f64, bms_soc: f64, at_ms: f64) -> f64 {
        let bms = bms_soc.clamp(0.0, 100.0);
        self.bms_soc = Some(bms);

        let Some(mut soc) = self.soc else {
            // Guard against seeding from a single-frame 0.0% BMS glitch.
            if bms <= 0.0 && !self.pending_zero {
                self.pending_zero = true;
                self.last_at = Some(at_ms);
                self.last_a = Some(pack_a);
                return 0.0;
            }
            self.pending_zero = false;
            self.soc = Some(bms);
            self.net_ah = 0.0;
            self.full_anchored = bms >= FULL_REARM_SOC;
            self.last_at = Some(at_ms);
            self.last_a = Some(pack_a);
            return bms;
        };

        if let (Some(prev_at), Some(prev_a)) = (self.last_at, self.last_a) {
            let dt_ms = at_ms - prev_at;
            if dt_ms > 0.0 && dt_ms <= MAX_DT_MS {
                // 1. Trapezoidal coulomb counting
                let avg_a = (prev_a + pack_a) * 0.5;
                let raw_ah = avg_a * (dt_ms / 3_600_000.0);
                // Charge efficiency reduces the net charge stored when current is negative.
                let effective_ah = if raw_ah < 0.0 {
                    raw_ah * self.charge_efficiency
                } else {
                    raw_ah
                };
                self.net_ah += effective_ah;
                soc = (soc - (effective_ah / self.capacity_ah) * 100.0).clamp(0.0, 100.0);

                // 2. Full-charge auto-anchor (54.6+ V with tapered current for 5 min)
                if soc < FULL_REARM_SOC {
                    self.full_anchored = false;
                }
                if pack_v >= FULL_CHARGE_V && (-FULL_TAIL_A..=FULL_IDLE_A).contains(&pack_a) {
                    self.full_hold_ms += dt_ms;
                    if self.full_hold_ms >= FULL_HOLD_MS && !self.full_anchored {
                        soc = 100.0;
                        self.net_ah = 0.0;
                        self.full_anchored = true;
                    }
                } else {
                    self.full_hold_ms = 0.0;
                }

                // 3. Rested OCV knee correction (outside flat 51.2–54.0 V plateau)
                if pack_a.abs() <= REST_CURRENT_A {
                    self.rest_ms += dt_ms;
                    let alpha_v = 1.0 - (-dt_ms / REST_V_TAU_MS).exp();
                    let smooth_v = match self.rest_v {
                        Some(v) => v + alpha_v * (pack_v - v),
                        None => pack_v,
                    };
                    self.rest_v = Some(smooth_v);

                    if self.rest_ms >= REST_HOLD_MS {
                        if let Some(target) = ocv_knee_soc(smooth_v) {
                            let err = target - soc;
                            if err.abs() > KNEE_DEADBAND_PCT {
                                let alpha = 1.0 - (-dt_ms / KNEE_TAU_MS).exp();
                                soc = (soc + alpha * err).clamp(0.0, 100.0);
                            }
                        }
                    }
                } else {
                    self.rest_ms = 0.0;
                    self.rest_v = None;
                }

                self.soc = Some(soc);
            } else if dt_ms > MAX_DT_MS {
                // Gap too long to assume steady state: reset hold timers.
                self.full_hold_ms = 0.0;
                self.rest_ms = 0.0;
                self.rest_v = None;
            }
            if dt_ms >= 0.0 {
                self.last_at = Some(at_ms);
                self.last_a = Some(pack_a);
            }
        } else {
            self.last_at = Some(at_ms);
            self.last_a = Some(pack_a);
        }

        soc
    }

    /// Explicitly re-anchor the estimated SOC (e.g., after a full charge or
    /// loading a persisted value) and reset the cumulative Ah counter and hold timers.
    pub fn reset(&mut self, soc: f64) {
        let clamped = soc.clamp(0.0, 100.0);
        self.soc = Some(clamped);
        self.net_ah = 0.0;
        self.pending_zero = false;
        self.full_hold_ms = 0.0;
        self.full_anchored = clamped >= FULL_REARM_SOC;
        self.rest_ms = 0.0;
        self.rest_v = None;
    }

    /// Clear all state back to uninitialized.
    pub fn clear(&mut self) {
        self.soc = None;
        self.net_ah = 0.0;
        self.last_at = None;
        self.last_a = None;
        self.pending_zero = false;
        self.bms_soc = None;
        self.full_hold_ms = 0.0;
        self.full_anchored = false;
        self.rest_ms = 0.0;
        self.rest_v = None;
    }

    /// Current estimated SOC (`0.0..=100.0`), or `None` before seeding.
    pub fn soc(&self) -> Option<f64> {
        self.soc
    }

    /// Cumulative Ah discharged since seed/reset (+ discharged, − charged).
    pub fn net_ah(&self) -> f64 {
        self.net_ah
    }

    /// Latest raw BMS-reported SOC.
    pub fn bms_soc(&self) -> Option<f64> {
        self.bms_soc
    }

    /// Difference between our estimate and the BMS (`est - bms`), in percentage points.
    pub fn drift_pct(&self) -> Option<f64> {
        Some(self.soc? - self.bms_soc?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn approx(a: f64, b: f64, tol: f64) {
        assert!((a - b).abs() <= tol, "expected {b}, got {a} (tol {tol})");
    }

    #[test]
    fn integrates_discharge_and_charge() {
        let mut est = SocEstimator::new(1100.0).with_charge_efficiency(0.995);
        assert_eq!(est.soc(), None);

        // Seed at 80.0% (mid-plateau voltage 52.8 V)
        approx(est.update(110.0, 52.8, 80.0, 0.0), 80.0, 1e-9);
        // 110 A discharge for 1 hour = 110 Ah = 10% (in 1 s steps)
        let mut t = 0.0;
        for _ in 0..3600 {
            t += 1000.0;
            est.update(110.0, 52.4, 80.0, t);
        }
        approx(est.soc().unwrap(), 70.0, 1e-6);
        approx(est.net_ah(), 110.0, 1e-6);
        approx(est.drift_pct().unwrap(), -10.0, 1e-6);

        // -110 A charge for 1 hour at 99.5% efficiency = 109.45 Ah stored = +9.95%
        // Re-seed last sample at -110 A at the start of the charge hour so the
        // first trapezoid isn't half discharge / half charge.
        est.update(-110.0, 53.2, 70.0, t);
        for _ in 0..3600 {
            t += 1000.0;
            est.update(-110.0, 53.2, 70.0, t);
        }
        approx(est.soc().unwrap(), 79.95, 1e-6);
        approx(est.net_ah(), 0.55, 1e-6);
    }

    #[test]
    fn uses_trapezoidal_rule() {
        let mut est = SocEstimator::new(1000.0).with_charge_efficiency(1.0);
        est.update(0.0, 52.5, 50.0, 0.0);
        // Linear ramp from 0 A to 100 A over 3.6 s => avg 50 A * 0.001 h = 0.05 Ah = 0.005%
        est.update(100.0, 52.3, 50.0, 3600.0);
        approx(est.net_ah(), 0.05, 1e-9);
        approx(est.soc().unwrap(), 49.995, 1e-9);
    }

    #[test]
    fn ignores_bms_soc_drift_and_glitches() {
        // Mimics the Dec 11 port-soc-drop log: ~160 A for 650 s (~28.89 Ah = -2.63%)
        // while the BMS SOC collapses from 72.5% to 49.5%.
        let mut est = SocEstimator::default();
        est.update(160.0, 51.6, 72.5, 0.0);
        for i in 1..=650 {
            let bms = 72.5 - (i as f64 / 650.0) * 23.0;
            est.update(160.0, 51.6, bms, i as f64 * 1000.0);
        }
        let expected = 72.5 - (160.0 * 650.0 / 3600.0) / CAPACITY_AH * 100.0;
        approx(est.soc().unwrap(), expected, 1e-6);
        approx(est.drift_pct().unwrap(), expected - 49.5, 1e-6);

        // Single-frame 0% glitch + 56.1 V spike mid-run has no effect on our estimate.
        let before = est.soc().unwrap();
        est.update(160.0, 56.1, 0.0, 651_000.0);
        assert!(est.soc().unwrap() < before && est.soc().unwrap() > before - 0.1);
    }

    #[test]
    fn guards_against_single_frame_zero_on_seed() {
        let mut est = SocEstimator::default();
        est.update(0.0, 53.2, 0.0, 0.0);
        assert_eq!(est.soc(), None);

        // Next frame is real: seeds at 85.5%.
        approx(est.update(0.0, 53.2, 85.5, 100.0), 85.5, 1e-9);
        assert_eq!(est.soc(), Some(85.5));

        // Two consecutive 0.0% frames on startup are accepted as genuinely empty.
        let mut empty = SocEstimator::default();
        empty.update(0.0, 46.0, 0.0, 0.0);
        assert_eq!(empty.soc(), None);
        empty.update(0.0, 46.0, 0.0, 100.0);
        assert_eq!(empty.soc(), Some(0.0));
    }

    #[test]
    fn skips_large_gaps_and_clamps_bounds() {
        let mut est = SocEstimator::new(100.0).with_charge_efficiency(1.0);
        est.update(100.0, 52.5, 50.0, 0.0);
        // 10-second gap exceeds MAX_DT_MS (5 s): skipped, then integration resumes.
        est.update(100.0, 52.5, 50.0, 10_000.0);
        assert_eq!(est.net_ah(), 0.0);
        assert_eq!(est.soc(), Some(50.0));

        // Normal 3.6 s step resumes counting.
        est.update(100.0, 52.5, 50.0, 13_600.0);
        approx(est.net_ah(), 0.1, 1e-9);
        approx(est.soc().unwrap(), 49.9, 1e-9);

        // Out-of-order timestamp is ignored.
        est.update(100.0, 52.5, 50.0, 12_000.0);
        approx(est.net_ah(), 0.1, 1e-9);

        // Clamps to 0% and 100%.
        est.reset(0.01);
        est.update(100.0, 48.0, 0.0, 13_600.0);
        est.update(100.0, 48.0, 0.0, 17_200.0);
        assert_eq!(est.soc(), Some(0.0));

        est.reset(99.99);
        est.update(-100.0, 54.0, 100.0, 17_200.0);
        est.update(-100.0, 54.0, 100.0, 20_800.0);
        assert_eq!(est.soc(), Some(100.0));
    }

    #[test]
    fn reset_reanchors_and_zeroes_ah() {
        let mut est = SocEstimator::new(1000.0);
        est.update(100.0, 52.5, 60.0, 0.0);
        est.update(100.0, 52.5, 60.0, 3600.0);
        assert!(est.net_ah() > 0.0);

        est.reset(95.0);
        assert_eq!(est.soc(), Some(95.0));
        assert_eq!(est.net_ah(), 0.0);
        // Continues integrating from the previous timestamp/current.
        est.update(100.0, 52.5, 60.0, 7200.0);
        approx(est.net_ah(), 0.1, 1e-9);
        approx(est.soc().unwrap(), 94.99, 1e-9);
    }

    #[test]
    fn full_charge_auto_anchors_after_sustained_taper() {
        let mut est = SocEstimator::default();
        // Start drifted low (92%) while actually finishing charge at 54.9 V, -3.0 A.
        est.update(-3.0, 54.9, 92.0, 0.0);
        // 4 minutes (240 s): not anchored yet.
        for s in 1..=240 {
            est.update(-3.0, 54.9, 92.0, s as f64 * 1000.0);
        }
        assert!(est.soc().unwrap() < 93.0);

        // Reach 5 minutes (300 s): anchors to 100% and zeroes net_ah.
        for s in 241..=300 {
            est.update(-3.0, 54.9, 92.0, s as f64 * 1000.0);
        }
        approx(est.soc().unwrap(), 100.0, 1e-9);
        approx(est.net_ah(), 0.0, 1e-9);
    }

    #[test]
    fn full_charge_ignores_partial_charge_and_spikes() {
        let mut est = SocEstimator::default();
        // Mimics charge-end-port: 53.8 V, -24 A then +0.6 A at 53.6 V for 10 min.
        est.update(-24.0, 53.8, 86.0, 0.0);
        for s in 1..=300 {
            est.update(-24.0, 53.8, 86.0, s as f64 * 1000.0);
        }
        for s in 301..=900 {
            est.update(0.6, 53.6, 86.0, s as f64 * 1000.0);
        }
        // Must NOT jump to 100% (voltage was below 54.6 V and flat plateau).
        assert!(est.soc().unwrap() < 87.0);

        // Brief 56.1 V spike (like departure-port) does not trigger full anchor.
        est.update(0.2, 56.1, 86.0, 901_000.0);
        est.update(0.2, 56.1, 86.0, 902_000.0);
        est.update(0.2, 53.2, 86.0, 903_000.0);
        assert!(est.soc().unwrap() < 87.0);
    }

    #[test]
    fn ocv_knee_table_has_flat_plateau_deadzone() {
        assert_eq!(ocv_knee_soc(44.8), Some(0.0));
        assert_eq!(ocv_knee_soc(49.6), Some(5.0));
        assert_eq!(ocv_knee_soc(50.6), Some(10.0));
        assert_eq!(ocv_knee_soc(51.2), Some(15.0));
        // Flat plateau returns None
        assert_eq!(ocv_knee_soc(51.3), None);
        assert_eq!(ocv_knee_soc(52.5), None);
        assert_eq!(ocv_knee_soc(53.6), None);
        assert_eq!(ocv_knee_soc(53.9), None);
        // Upper knee
        assert_eq!(ocv_knee_soc(54.0), Some(97.0));
        assert_eq!(ocv_knee_soc(54.4), Some(99.0));
        assert_eq!(ocv_knee_soc(54.8), Some(100.0));
    }

    #[test]
    fn lower_knee_corrects_drifted_soc_after_rest() {
        let mut est = SocEstimator::default();
        // Drifted high at 35%, actually resting at 50.6 V (10% OCV) with 0 A.
        est.update(0.0, 50.6, 35.0, 0.0);

        // During the first 29 minutes of rest, no knee correction fires.
        for s in 1..=1740 {
            est.update(0.0, 50.6, 35.0, s as f64 * 1000.0);
        }
        approx(est.soc().unwrap(), 35.0, 1e-6);

        // After 30 min rest + 30 min on the knee (3 time constants), converges close to 10%.
        for s in 1741..=3600 {
            est.update(0.0, 50.6, 35.0, s as f64 * 1000.0);
        }
        let s = est.soc().unwrap();
        assert!(s > 10.0 && s < 12.0, "expected ~11.2%, got {s}");
    }

    #[test]
    fn upper_knee_corrects_after_rest_and_plateau_never_corrects() {
        // Upper knee: drifted low at 85%, resting at 54.4 V (99% OCV) for 1 hour.
        let mut hi = SocEstimator::default();
        hi.update(0.0, 54.4, 85.0, 0.0);
        for s in 1..=3600 {
            hi.update(0.0, 54.4, 85.0, s as f64 * 1000.0);
        }
        let s = hi.soc().unwrap();
        assert!(s > 97.5 && s <= 99.0, "expected ~98.3%, got {s}");

        // Flat plateau (52.5 V): 2 hours of rest must not alter SOC at all.
        let mut mid = SocEstimator::default();
        mid.update(0.0, 52.5, 42.0, 0.0);
        for s in 1..=7200 {
            mid.update(0.0, 52.5, 42.0, s as f64 * 1000.0);
        }
        approx(mid.soc().unwrap(), 42.0, 1e-9);
    }
}
