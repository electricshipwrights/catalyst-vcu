# Elcon HK-J: undocumented CAN frames and AC input detection

Notes from analysing boat CAN logs (`~/logs/CAN_00026.log`, `CAN_00027.log`,
candump format) captured 2026-12-10/11, cross-checked against Tiecheng / Elcon
hardware documentation. Two charging sessions are in the logs:

| Session | Log file(s) | Shore power | Charging |
|---|---|---|---|
| 2026-12-10 23:57 → 2026-12-11 09:04 | `CAN_00026.log`, start of `CAN_00027.log` | 110 V | ~00:01–06:28 (~6.5 h); AC unplugged at 09:04:05 |
| 2026-12-11 14:11 → 15:22 | `CAN_00027.log` (ends 15:30) | 220 V | ~14:12–14:29, several start/stops |

Both chargers were commanded identically in both sessions: 55.0 V / 25.0 A
(`1806ExF4#022600FA00000000`, plus `0226000001000000` STOP frames between
the 220 V runs).

## Bus layout

| Charger | Bus | Command ID | Status ID |
|---|---|---|---|
| E5 | can5 | `0x1806E5F4` | `0x18FF50E5` |
| E7 | can4 | `0x1806E7F4` | `0x18FF50E7` |

## The documented status frame does not show AC voltage

`0x18FF50Ex` looks the same in both sessions:

- Output ~24.7–24.9 A, ~1.31 kW per charger, in both. The 25 A setpoint is
  what limits output, and 110 V can supply that just as well as 220 V.
- Bytes 5–7 are always `00`.
- The flags byte only uses `0x00`, `0x10` (comm timeout) and `0x14` (comm
  timeout + "input voltage wrong"). `0x04` appears only at the end of each
  session, when AC was removed. It tells you whether AC is present, not what
  voltage it is.

## Undocumented frames: 0x18000000 / 0x18000001 / 0x18000002

Each charger's bus also carries three extended IDs (`0x18000000–02`) that do
not appear in any published Elcon/TC BMS protocol spec, OpenInverter docs,
or public Tiecheng (`铁城`) documentation.

### Why they exist: dual-module Master–Slave architecture

Tiecheng / Elcon product sheets confirm that the 6.6 kW HK-J
(`HK-J-H66-80`, rated 18–68 VDC / 80 A max) is built internally from two
parallel 3.3 kW modules (`HK-J-H66-40`, rated 18–68 VDC / 40 A max each)
inside one potted IP67 housing. One 3.3 kW module acts as **Master**
(speaking `0x1806ExF4` / `0x18FF50Ex` to the external BMS) and coordinates
the second 3.3 kW **Slave** module over CAN — wired onto the **same physical
CAN transceiver** as the external BMS bus.

### Node identities, addressing, and timing

Microsecond timing shows that `0x18FF50Ex`, `0x18000002`, and `0x18000000`
all share the exact same 10.00 ms timer tick (drifting together at ~−560 ppm),
confirming they originate from the same MCU (the **Master**, node `01`). The
addressing scheme is `0x180000<dest>` with `payload[0] = <src>`:

- `0x18000002` (`01 ...`): **Master (`01`) → Slave (`02`)** unicast
- `0x18000001` (`02 ...`): **Slave (`02`) → Master (`01`)** unicast (three
  back-to-back replies ~560 µs apart, sent ~2.3–6.4 ms after the `01 8B` poll)
- `0x18000000` (`01 ...`): **Master (`01`) → Broadcast (`00`)**

Two fixed periodic schedules run continuously while AC is present:

- **420 ms control loop** (42 ticks of 10 ms):
  - `t = 0 ms`: Master polls `0x18000002#01 8B 765D 765E 765F`
  - `t + ~2–6 ms`: Slave responds on `0x18000001` with `765D`, `765E`, `765F`
  - `t = +10 ms`: Master writes `0x18000002#01 80 7660 ...`
  - `t = +20 ms` and `+230 ms` (every **210 ms**, ~4.76 Hz): Master broadcasts `0x18000000#01 80 7661 ...`
- **1000 ms (1 Hz) status pair**:
  - Master sends `0x18000002#01 00 5007 ...` and, **10.00 ms later**,
    broadcasts `0x18FF50Ex`.

| ID | Payload | Interpretation |
|---|---|---|
| `0x18000002` | `01 8B 765D 765E 765F` | Master → Slave read request for `765D`, `765E`, `765F` |
| `0x18000001` | `02 8C <reg:2> <val:4>` | Slave → Master read response, one frame per register |
| `0x18000002` | `01 80 7660 02A8 <val:2>` | Master → Slave write to `7660`; `<val>` = high word of `765E` |
| `0x18000000` | `01 80 7661 14 <xx> <val:2>` | Master broadcast write to `7661` (`14CF<val>` while running, `14000000` when idle, `14000FFF` exclusively when AC is removed) |
| `0x18000002` | `01 00 5007 <word> <word>` | Master → Slave mode/state word, 1 Hz (10 ms before `0x18FF50Ex`) |

All values are big-endian.

> **Multi-charger bus warning:** Because the low byte of `0x18000000–02` is
> hardcoded regardless of the charger's external `E5`/`E7` address, putting
> two 6.6 kW HK-J chargers on the **same physical CAN bus** will cause each
> Master to overwrite the other unit's Slave registers (`7660`, `7661`, `5007`)
> and cause CAN arbitration collisions whenever both Slaves transmit
> differing `0x18000001` payloads simultaneously. Keeping `E5` (`can5`) and
> `E7` (`can4`) on separate CAN interfaces is required for clean operation.

### Register 0x765E (and 0x7660): tells 110 V from 220 V

Response `028C765E <hi:2> <lo:2>` (while AC is present, both 16-bit words
repeat the same value; when AC is removed, `0001 0000` or `0000 0000` appears,
and `0x7660` always echoes the high word `02A8 <765E_hi>`):

| | 110 V | 220 V |
|---|---|---|
| Idle (even in comm timeout) | 151–152 | **400** (`0x0190`) |
| Charging ~1.3 kW | sags to 141 | **400 (unchanged)** |
| After load stops | climbs back 142→151 over ~17 s ($\tau \approx 4.0\text{ s}$) | 400 |
| AC removed / not ready | `0001 0000` or `0000 0000` | `0001 0000` or `0000 0000` |

**Practical rule:** `0x765E` updates passively every 420 ms even when the
charger is idle (no BMS commands needed). If it reads **400** (`0x0190`), the
charger is on high-line (220 V). If it reads roughly **140–155**, it is on
low-line (110 V). If it drops to **0 or 1**, AC is absent.

**Physical meaning (inferred, not confirmed by manufacturer docs):**

Rather than being the internal PFC DC bus voltage in Volts, the evidence
points strongly to `0x765E` being each module's **AC-derated maximum output
current capability (`I_max`) in `0.1 A/bit`**:

1. **Zero ADC jitter on 220 V:** Across all 10,016 consecutive 220 V frames in
   `CAN_00027.log` (spanning cold idle and 1.3 kW load steps), `0x765E` is
   `0190 0190` (`400`) 100.00% of the time without a single `399` or `401`.
   `400` (**40.0 A**) is the exact maximum output current rating of a single
   3.3 kW `HK-J-H66-40` module.
2. **`0x7660` (`02A8 <val>`) matches `(V_max, I_max)`:** `0x02A8` = `680` =
   **68.0 V**, the exact rated maximum DC voltage of the `HK-J-H66-40 / -80`
   (`18–68 VDC`). Paired with `0x0190` = `400` (`40.0 A`), `0x7660` shares
   the exact `(0.1 V/bit, 0.1 A/bit)` layout of `0x765F`.
3. **Topology & filter dynamics:** An isolated DC-DC converter wound to reach
   68 V from a ~400 V PFC bus boosts 110 V AC to ~400 V DC under load (it
   could not deliver 53.1 V if its primary DC bus actually sagged to 141 V).
   On 110 V, `0x765E` tracks AC line sag (`152 → 140` during PFC pre-charge
   inrush at `00:00:47.62`, ~1.7 s before DC output ramps up, and `141 → 151`
   along a clean first-order exponential with $\tau \approx 4.0\text{ s}$
   after load stops) — consistent with a fast-attack / slow-release filtered
   low-line current-derate ceiling (`14.1–15.2 A` per module ≈ `28–30 A`
   combined at ~53 V, ~1.5–1.6 kW).

### Register 0x7661: exact load-share command

Across all 18 active `14CF<val>` values observed in both logs, the lower 16 bits
follow an **exact integer formula** with zero exceptions:

```
7661_low16 = min(floor(1024000 / (M + S)), 0x0FFF)
```

where `S` is the Slave's `0x765E` and `M` is the **Master's own internal
`0x765E`** (not broadcast directly on CAN). Because `M` and `S` can differ by
1–2 counts during line transients, `7661` exhibits half-steps between symmetric
`M = S` points:

| `M` (Master) | `S` (Slave) | `M + S` | `7661` (hex = dec) | `floor(1024000 / (M+S))` |
|---|---|---|---|---|
| 400 | 400 | 800 | `0x0500` = 1280 | 1280 |
| 152 | 152 | 304 | `0x0D28` = 3368 | 3368 |
| 145 | 152 | 297 | `0x0D77` = 3447 | 3447 |
| 144 | 146 | 290 | `0x0DCB` = 3531 | 3531 |
| 143 | 143 | 286 | `0x0DFC` = 3580 | 3580 |
| 142 | 141 | 283 | `0x0E22` = 3618 | 3618 |
| 141 | 141 | 282 | `0x0E2F` = 3631 | 3631 |
| 0/1 | 0/1 | ≤ 2 | `0x0FFF` = 4095 | clamped (`14000FFF` on AC loss) |

Notice `1,024,000 = 250 × 4096`, where `250` is the commanded current (`25.0 A`
in `0.1 A/bit`) and `4096` (`0x1000`, clamped to `0x0FFF`) is 12-bit full scale
— making `7661_low16 = (I_cmd / (M + S)) × 4096` a **12-bit proportional load
share** across both modules (`~31.25%` of `40.0 + 40.0 A` on 220 V; `~88.7%` of
`14.1 + 14.1 A` on 110 V). Likewise, byte 5 (`0xCF` = `207`) matches
`round((55.0 V / 68.0 V) × 256) = 207` (an 8-bit voltage scale). Both
scalings remain inferred until tested at another setpoint.

`0x18000000` therefore also distinguishes input range directly while charging:
`14CF0E2F` (range `14CF0D28`–`14CF0E49`) on 110 V vs. `14CF0500` on 220 V.

### Other registers

- **0x765F** (`<output V:2> <output I:2>`): Both words use **`0.1 V/bit` and
  `0.1 A/bit`** — reporting the **Slave 3.3 kW module's half** of charger
  output. For example `0213007C` = `53.1 V, 12.4 A` (half of the `24.8 A` total
  in `0x18FF50Ex`). During startup ramp-up (`CAN_00026.log` at `00:00:50.08`),
  `765F` reports `020D004E` (`7.8 A` Slave) while `18FF50E5` reports
  `020E00BA` (`18.6 A` total = `10.8 A` Master + `7.8 A` Slave) before both
  modules equalize at `12.4 A + 12.3 A = 24.7 A` one second later.
- **0x765D** (`<fault:2> <temp:1> 01`):
  - Upper 16-bit word is `0000` while AC is good, flipping immediately to
    `0001` (`00017C01` / `00017901`) on AC loss (`09:04:05.247` and
    `15:21:21.916`, ~130–880 ms before status flag `0x04` sets in
    `0x18FF50Ex`).
  - `XX` tracks module temperature, likely with a `−100 °C` offset
    (`T_°C = XX − 100`): after sitting unpowered for ~5 h, both `E5` and `E7`
    booted at `0x6C = 108` (`8 °C`) and warmed to `0x79 = 121` (`21 °C`) on
    220 V; overnight on 110 V it rose `124 → 133` (`24 → 33 °C`) and cooled
    back while idle.
- **0x5007** mode word (all 5 observed values decoded):
  - `AAAA0000` = commanded ON / running OK (status flags `0x00`)
  - `0000AAAA` = commanded OFF / standby via BMS STOP frame `1806ExF4#...01000000` (`control = 0x01`, status flags `0x00`)
  - `00050002` = comm timeout (status flag `0x10`)
  - `00020001` = AC input fault (status flag `0x14`)
  - `88882222` = initial ~5 s power-on boot grace window before comm timeout trips (`14:11:17–21`, status flags `0x00`)

## Caveats

- Both logs only command `55.0 V / 25.0 A`. Testing a different current (e.g.
  `20.0 A`) or voltage (e.g. `55.4 V`) will immediately confirm whether
  `1,024,000` in `7661` scales as `I_cmd × 4096` and `0xCF` scales as
  `round((V_cmd / 68.0) × 256)`.
- The maximum power/current cap on 110 V is not directly tested (the 25 A
  setpoint stayed below ~28–30 A).
- The physical units of `765E` and `765D` temperature offset are inferred
  from behavior and rated module specs rather than manufacturer source docs.
- It is not known whether `765D–765F` (or other registers) can be polled by
  an external node on demand.

## Reproducing

```sh
# CAN_00027.log spans the tail of the 110V idle (00970097), AC loss (00010000), and 220V (01900190):
grep -E '1800000[0-2]#' ~/logs/CAN_00027.log | grep '8C765E'
```
