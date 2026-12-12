#!/usr/bin/env python3
"""Cut replay chunks for the bench from the boat's candump -L logs.

The logger that made these (Dec 10–11 2026) carries each side on one bus:
can4 = port (Orion BMS, Elcon at 0xE7, motor controller), can5 = starboard
(Orion BMS, Elcon at 0xE5, motor controller, throttle). Each chunk becomes
two SLCAN files, one per side, for the bench's replay source:

    pnpm bus --port=replay:logs/<chunk>-port.txt.gz --stbd=replay:logs/<chunk>-stbd.txt.gz

Frames are kept as logged, but only those the bench's gateway stand-in knows
which bus to put on: the Orion's 0x6B0, 0x6B1 and 0x036; the Elcon's status,
command and internal frames (0x18000000–02, see ELCON.md);
and the motor controller's DC bus, 0x423. The motor controller's other PDOs,
the throttle and the CANopen heartbeats are left out. Chunks are written
gzipped (the bench reads .gz logs).

Usage: extract_chunks.py OUT_DIR LOG...
"""
import gzip
import os
import sys
from datetime import datetime
from zoneinfo import ZoneInfo

TZ = ZoneInfo('America/Vancouver')
SIDES = {'can4': 'port', 'can5': 'stbd'}

# name, start, end (Pacific), what it shows
CHUNKS = [
    ('2026-12-10-charge-start', '2026-12-10 23:58', '2026-12-11 00:08',
     'idle on 110 V shore power, then both chargers ramp to the BMS’s 25 A cap'),
    ('2026-12-11-charge-end', '2026-12-11 06:24', '2026-12-11 06:34',
     'overnight charging stops at 86/87 %, chargers stay on the bus at 0 A'),
    ('2026-12-11-departure', '2026-12-11 09:02', '2026-12-11 09:30',
     'shore power unplugged (09:04), port loads of ~45 A cycling, motors up, then cruise at ~93 A / 1000 rpm'),
    ('2026-12-11-full-power', '2026-12-11 10:24', '2026-12-11 10:40',
     'cruise, then full power at ~175 A / 1200 rpm (load bar scale 100 → 200)'),
    ('2026-12-11-port-soc-drop', '2026-12-11 10:39', '2026-12-11 10:49',
     'full power; port BMS’s SOC falls 72 → 50 % in about 70 s'),
    ('2026-12-11-docking', '2026-12-11 11:08', '2026-12-11 11:21',
     'throttle back from full power, maneuvering bursts on each motor, motors off'),
    ('2026-12-11-afternoon-shore', '2026-12-11 13:56', '2026-12-11 14:31',
     'port SOC jumps 50 → 69 %, then 220 V shore power on top of ~10 A of (unreported) solar, chargers cycling'),
]


def unix(s):
    return datetime.strptime(s, '%Y-%m-%d %H:%M').replace(tzinfo=TZ).timestamp()


KEEP = {'6B0', '6B1', '036', '423', '18FF50E5', '18FF50E7', '1806E5F4', '1806E7F4',
        '18000000', '18000001', '18000002'}


def main():
    out_dir, logs = sys.argv[1], sys.argv[2:]
    windows = [(n, unix(a), unix(b), w) for n, a, b, w in CHUNKS]
    # Each side's frames by time: the logger stamps the Orion's charger
    # commands up to 0.2 ms out of order, which replay (with stamps that wrap
    # every 60 s) would take as a minute's gap
    chunks = {}
    for log in logs:
        for line in open(log):
            p = line.split()
            if len(p) < 3 or p[1] not in SIDES:
                continue
            t = float(p[0][1:-1])
            hits = [w for w in windows if w[1] <= t < w[2]]
            if not hits:
                continue
            cid, _, d = p[2].partition('#')
            if cid not in KEEP:
                continue
            frame = f"{'T' if len(cid) > 3 else 't'}{cid}{len(d) // 2}{d}"
            for name, *_ in hits:
                chunks.setdefault(f'{name}-{SIDES[p[1]]}', []).append((t, frame))
    counts = {}
    for key, frames in chunks.items():
        frames.sort(key=lambda f: f[0])
        with gzip.open(os.path.join(out_dir, key + '.txt.gz'), 'wt') as f:
            for t, frame in frames:
                f.write(f'{frame}{int(t * 1000) % 60000:04X}\n')
        counts[key] = len(frames)
    for name, a, b, what in windows:
        n = ' / '.join(f"{counts.get(f'{name}-{s}', 0)}" for s in ('port', 'stbd'))
        print(f'{name}  {(b - a) / 60:.0f} min  frames {n}  — {what}')


if __name__ == '__main__':
    main()
