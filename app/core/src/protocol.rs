//! Decoders for the frames the display uses, mirroring ui/shared/protocol.ts.

pub const ORION_PACK: u32 = 0x6b0;
pub const ORION_LIMITS: u32 = 0x6b1;
pub const PGN_BATTERY_STATUS: u32 = 127508;
pub const MPPT_SOURCES: [u8; 4] = [0x22, 0x23, 0x24, 0x25];
/// House loads that report on NMEA 2000 (CAN6), one of each per side (port,
/// starboard), with the current each draws as PGN 127508's current. All
/// assumed, to revisit: which devices, their PGN and addresses, and sides.
pub const INVERTER_SOURCES: [u8; 2] = [0x30, 0x31];
pub const HEATER_SOURCES: [u8; 2] = [0x32, 0x33];
/// NMEA 2000 System Time (CAN6): UTC date and time from a GPS or chartplotter.
pub const PGN_SYSTEM_TIME: u32 = 126992;

/// The motor controller (CANopen node 0x23): TPDO3, the DC bus, at about
/// 10 Hz. DC current (0.1 A, signed LE, + = drawn from the battery), then DC
/// voltage (0.01 V, LE); bytes 4–7 unknown.
pub const MOTOR_STATUS: u32 = 0x423;
/// Elcon charger status, by source address: port's charger is 0xE7 and
/// starboard's 0xE5.
pub const ELCON_ADDRESSES: [u8; 2] = [0xe7, 0xe5];
const ELCON_STATUS_BASE: u32 = 0x18ff_5000;

pub fn is_elcon_status(id: u32) -> bool {
    id & !0xff == ELCON_STATUS_BASE && ELCON_ADDRESSES.contains(&((id & 0xff) as u8))
}
pub const ELCON_FLAG_INPUT_VOLTAGE: u8 = 4;
/// The Elcon's slave module replying with a register (see ELCON.md).
pub const ELCON_SLAVE_REPLY: u32 = 0x1800_0001;
pub const ELCON_LINE_REGISTER: u16 = 0x765e;

/// Register 0x765E as the shore supply: about 140–152 on 120 V, 400 on 240 V,
/// 0 or 1 with no AC. Volts (120 or 240), 0 without AC, or `None` for any
/// other frame.
pub fn decode_shore_volts(d: &[u8]) -> Option<i32> {
    if d.len() != 8 || d[0] != 2 || d[1] != 0x8c || u16::from_be_bytes([d[2], d[3]]) != ELCON_LINE_REGISTER {
        return None;
    }
    Some(match u16::from_be_bytes([d[4], d[5]]) {
        0 | 1 => 0,
        v if v >= 300 => 240,
        _ => 120,
    })
}

fn u16be(d: &[u8], i: usize) -> f64 {
    f64::from(u16::from_be_bytes([d[i], d[i + 1]]))
}
fn s16be(d: &[u8], i: usize) -> f64 {
    f64::from(i16::from_be_bytes([d[i], d[i + 1]]))
}
fn u16le(d: &[u8], i: usize) -> u16 {
    u16::from_le_bytes([d[i], d[i + 1]])
}

fn orion_valid(id: u32, d: &[u8]) -> bool {
    d.len() == 8 && u32::from(d[7]) == d[..7].iter().fold(id + 8, |s, &b| s + u32::from(b)) & 0xff
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct OrionPack {
    /// Positive = discharge.
    pub pack_a: f64,
    pub pack_v: f64,
    pub soc: f64,
    pub relays: u16,
}

pub fn decode_orion_pack(d: &[u8]) -> Option<OrionPack> {
    orion_valid(ORION_PACK, d).then(|| OrionPack {
        pack_a: s16be(d, 0) / 10.0,
        pack_v: u16be(d, 2) / 10.0,
        soc: f64::from(d[4]) / 2.0,
        relays: u16::from_be_bytes([d[5], d[6]]),
    })
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct OrionLimits {
    pub dcl: f64,
    pub ccl: f64,
    pub t_hi: f64,
    pub t_lo: f64,
}

pub fn decode_orion_limits(d: &[u8]) -> Option<OrionLimits> {
    orion_valid(ORION_LIMITS, d).then(|| OrionLimits {
        dcl: u16be(d, 0),
        ccl: u16be(d, 2),
        t_hi: f64::from(d[4] as i8),
        t_lo: f64::from(d[5] as i8),
    })
}

pub fn n2k_pgn(id: u32) -> u32 {
    let pgn = (id >> 8) & 0x3ffff;
    if (pgn >> 8) & 0xff < 240 {
        pgn & 0x3ff00
    } else {
        pgn
    }
}

pub fn n2k_source(id: u32) -> u8 {
    (id & 0xff) as u8
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct BatteryStatus {
    pub instance: u8,
    pub v: f64,
    pub a: Option<f64>,
    pub temp_c: Option<f64>,
    pub sid: u8,
}

pub fn decode_battery_status(d: &[u8]) -> Option<BatteryStatus> {
    if d.len() != 8 {
        return None;
    }
    let a = u16le(d, 3) as i16;
    let t = u16le(d, 5);
    Some(BatteryStatus {
        instance: d[0],
        v: f64::from(u16le(d, 1)) / 100.0,
        a: (a != 0x7fff).then(|| f64::from(a) / 10.0),
        temp_c: (t != 0xffff).then(|| f64::from(t) / 100.0 - 273.15),
        sid: d[7],
    })
}

/// PGN 126992 as UTC ms since the epoch: days since 1970 (bytes 2–3) and the
/// time of day in 0.0001 s (bytes 4–7); `None` when either isn't available.
pub fn decode_system_time(d: &[u8]) -> Option<f64> {
    if d.len() != 8 {
        return None;
    }
    let days = u16le(d, 2);
    let t = u32::from_le_bytes([d[4], d[5], d[6], d[7]]);
    (days != 0xffff && t < 0xffff_fffe).then(|| f64::from(days) * 86_400_000.0 + f64::from(t) / 10.0)
}

/// The motor controller's DC current in A.
pub fn decode_motor_status(d: &[u8]) -> Option<f64> {
    (d.len() >= 4).then(|| f64::from(i16::from_le_bytes([d[0], d[1]])) / 10.0)
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ElconStatus {
    pub v: f64,
    pub a: f64,
    pub flags: u8,
}

pub fn decode_elcon_status(d: &[u8]) -> Option<ElconStatus> {
    (d.len() == 8).then(|| ElconStatus {
        v: u16be(d, 0) / 10.0,
        a: u16be(d, 2) / 10.0,
        flags: d[4],
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_logged_motor_and_charger_frames() {
        // can4 423#AC034E1400006142 and can4 18FF50E7#020F00F800000000 (Dec 11 logs)
        assert_eq!(decode_motor_status(&[0xAC, 0x03, 0x4E, 0x14, 0, 0, 0x61, 0x42]), Some(94.0));
        assert_eq!(decode_motor_status(&[0xFA, 0xFF, 0x4E, 0x14, 0, 0, 0, 0]), Some(-0.6));
        assert!(is_elcon_status(0x18FF50E7) && is_elcon_status(0x18FF50E5));
        assert!(!is_elcon_status(0x18FF50E6) && !is_elcon_status(0x1806E7F4) && !is_elcon_status(0x18000001));
        // 18000001#028C765E00970097 (110 V), 01900190 (220 V), 00010000 (AC lost), 028C765D00007901
        let reply = |reg: [u8; 2], v: [u8; 4]| [2, 0x8C, reg[0], reg[1], v[0], v[1], v[2], v[3]];
        assert_eq!(decode_shore_volts(&reply([0x76, 0x5E], [0x00, 0x97, 0x00, 0x97])), Some(120));
        assert_eq!(decode_shore_volts(&reply([0x76, 0x5E], [0x01, 0x90, 0x01, 0x90])), Some(240));
        assert_eq!(decode_shore_volts(&reply([0x76, 0x5E], [0x00, 0x01, 0x00, 0x00])), Some(0));
        assert_eq!(decode_shore_volts(&reply([0x76, 0x5D], [0x00, 0x00, 0x79, 0x01])), None);
    }

    #[test]
    fn decodes_logged_orion_frames() {
        // t6B080542020CACC04BC4089A and t6B1801EE00B61212008208D1 from 2026-07-10-16-02-18.txt
        let p = decode_orion_pack(&[0x05, 0x42, 0x02, 0x0C, 0xAC, 0xC0, 0x4B, 0xC4]).unwrap();
        assert_eq!(
            (p.pack_a, p.pack_v, p.soc, p.relays),
            (134.6, 52.4, 86.0, 0xc04b)
        );
        let l = decode_orion_limits(&[0x01, 0xEE, 0x00, 0xB6, 0x12, 0x12, 0x00, 0x82]).unwrap();
        assert_eq!((l.dcl, l.ccl, l.t_hi, l.t_lo), (494.0, 182.0, 18.0, 18.0));
    }

    #[test]
    fn rejects_bad_checksums_and_lengths() {
        assert!(decode_orion_pack(&[0x05, 0x42, 0x02, 0x0C, 0xAC, 0xC0, 0x4B, 0xC5]).is_none());
        assert!(decode_orion_pack(&[0x05, 0x42]).is_none());
        assert!(decode_battery_status(&[0; 7]).is_none());
    }

    #[test]
    fn splits_n2k_ids() {
        let id = (6 << 26) | (PGN_BATTERY_STATUS << 8) | 0x22;
        assert_eq!((n2k_pgn(id), n2k_source(id)), (PGN_BATTERY_STATUS, 0x22));
        // PDU1 (destination-addressed) PGNs drop the destination byte
        assert_eq!(n2k_pgn((3 << 26) | (0xEA12 << 8) | 0x05), 0xEA00);
    }

    #[test]
    fn decodes_n2k_system_time() {
        // 2026-06-21 22:00:00.5 UTC: day 20625, 79200.5 s
        let d = [7, 0xF0, 0x91, 0x50, 0x88, 0x09, 0x35, 0x2F];
        assert_eq!(decode_system_time(&d), Some(1_782_079_200_500.0));
        assert!(decode_system_time(&[7, 0xF0, 0xFF, 0xFF, 0, 0, 0, 0]).is_none());
    }

    #[test]
    fn decodes_n2k_battery_status_with_missing_fields() {
        let s = decode_battery_status(&[1, 0x5A, 0x14, 0xFF, 0x7F, 0xFF, 0xFF, 9]).unwrap();
        assert_eq!(
            (s.instance, s.v, s.a, s.temp_c, s.sid),
            (1, 52.1, None, None, 9)
        );
    }
}
