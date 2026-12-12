# VCU display bench

A prototyping bench for the electric boat display: one 320×240 screen, port and starboard batteries simulated, and the gateway (a PCAN router, `../GATEWAY.md`) that puts their frames on CAN1–6 and sends them to the display.

```
pnpm install
pnpm dev          # bus server (ws://localhost:5190/bus) + Vite
```

It needs Node and pnpm; without pnpm, `corepack enable pnpm` (Corepack comes with Node) or put `npx pnpm@10` in place of `pnpm`.

Open the URL Vite prints. Add `?display` to get the screen alone at 1×, which is what a kiosk would load.

## How it fits together

```
 PORT: sim | replay | candump | off           STBD: sim | replay | candump | off
  BMS, charger, motor ──CAN4──┐         ┌──CAN5── BMS, charger, motor, helm
  NMEA 2000 (MPPTs) ───CAN6───┤         │
                              ▼         ▼
                         gateway stand-in (server/gateway.ts)
                                   │ cannelloni packets per bus (or the real
                                   ▼ router's, over UDP)
                  src/display  (routes by bus, decodes bytes → UI)
```

- **The display only sees raw CAN frames.** It never reads sim state. `src/display/useSide.ts` picks a side's frames by gateway bus; `shared/gateway.ts` holds the bus mapping and the packet codec.
- `shared/protocol.ts` encodes and decodes every message. The simulator, the display, and the bench traffic tables all use it.
- `src/display/power.ts` and `range.ts` hold the pure view math: in/out/net and time to empty or full, and the range view's projection.

## Slint renderer

The bench can show either this React display or the Slint port in `../app`, which is what runs on the device. The Slint view shows the LCD's exact pixels. It shows React by default; switch with **renderer** in the toolbar. To build the Slint version, run `pnpm build:wasm` (setup is in `../app/README.md`). `pnpm parity` regenerates the fixtures that keep the Rust logic in step with `src/display` (the power view's readings and the range view's cases).

## Static hosting

`pnpm build:static` builds the bench for a static host (Netlify, GitHub Pages) into `dist/`, with relative paths so it works under a subpath. With no bus server, the page runs both sims and the gateway stand-in itself (`src/localBus.ts`, sharing `server/simBench.ts` with the server), so each visitor gets their own boat. Replay, candump and the real router need `pnpm dev`. Run `pnpm build:wasm` first so the Slint renderer is included; a host's build image would need Rust and wasm-bindgen to build it there.

On GitHub, `../.github/workflows/pages.yml` does this on every push to `main`: it runs the Rust tests, builds the WASM and the bench, and publishes them to GitHub Pages (Settings → Pages → Source: GitHub Actions). To publish elsewhere by hand:

```
pnpm build:wasm && pnpm build:static
netlify deploy --dir=dist            # a draft URL; add --prod to publish
```

## Messages

| Device | Bus | ID | Content |
|---|---|---|---|
| Orion BMS 2 | CAN4, CAN5 | `0x6B0` @ 125 Hz | pack current (0.1 A, signed BE, + = discharge), voltage (0.1 V), SOC (0.5 %), relay flags, checksum |
| Orion BMS 2 | CAN4, CAN5 | `0x6B1` @ 10 Hz | DCL, CCL (A), high/low temp (°C), checksum |
| Orion BMS 2 | CAN4, CAN5 | `0x036` @ 1 Hz | cell broadcast: id, voltage, resistance, open-circuit voltage |
| Orion BMS 2 | CAN4, CAN5 | `0x1806E7F4`, `0x1806E5F4` @ 1 Hz | Elcon command to its side's charger (port 0xE7, starboard 0xE5): max voltage and current (= CCL), and stop |
| Elcon charger | CAN4, CAN5 | `0x18FF50E7` (port), `0x18FF50E5` (stbd) @ 1 Hz | charging voltage, current and status flags; silent without shore power. Also `0x18000000`–`02`, the charger's two modules talking to each other ([ELCON.md](../ELCON.md)); the display reads the shore supply from the slave's register `0x765E` in `0x18000001` (120 V or 240 V, under the plug), and the sim sends it for its shore inlet (30 A: 120 V, 50 A: 240 V) |
| Victron MPPT 1–4 | CAN6 | `0x19F21422`–`25` @ 1 Hz | NMEA 2000 PGN 127508 Battery Status (LE) from sources 0x22–0x25: charge current into the battery = **solar in** |
| Inverter, heater | CAN6 (assumed) | `0x19F21430`–`33` @ 1 Hz | **placeholder**: PGN 127508 from 0x30/0x31 (inverter, port/stbd) and 0x32/0x33 (heater), current = what each draws |
| GPS (stand-in) | CAN6 | `0x19F01010` @ 1 Hz | NMEA 2000 PGN 126992 System Time from source 0x10: UTC days since 1970 and time of day (0.0001 s). The sim sends its clock (with the bench's season and time of day); the display's clock follows it while it's on the bus |
| Motor controller | CAN4, CAN5 | `0x423` @ 10 Hz | CANopen node 0x23's DC bus: current (0.1 A, signed LE, + = drawn) = propulsion, then voltage (0.01 V, LE) |
| Bench | bench (255) | `0x7F0` @ 1 Hz | stand-in MPPT allocation: one byte per MPPT (0 none, 1 port, 2 starboard) |

Orion checksum: `(id + 8 + sum(bytes 0..6)) & 0xFF`. This was verified against all frames in `../2026-07-10-16-02-18.txt`.

Derived values: `load out = solar + charger + pack current`. House = load out − propulsion, sampled when one of the side's MPPTs reports so the two agree; base = house − heater − inverter. The load bar stacks base, heater (steady house) and inverter (intermittent house) from the inner end, with the motor outermost. Net = in − out.

The load bars (and the input bar in the combined view) share one scale, the smallest of 50, 100, 200, 300 and 400 A that fits the longest bar on either side (`src/display/autoScale.ts`). It steps up once a bar passes 96% of the scale for 0.3 s, and down once the last 8 s have all fit within 90% of a smaller one, so cruise (≈ 88 A) sits at 100 and full throttle at 400. The bars ease to a new scale over half a second; the end labels change at once.

## Sources

Pick a source per side from the bench UI, or set it at startup:

```
pnpm bus --stbd=replay:../2026-07-10-16-02-18.txt
pnpm bus --port=candump:can0 --stbd=candump:can1     # on the CoreMP135 / any SocketCAN host
```

The gateway panel switches between the simulation and the real router (it listens on UDP 20001–20006). To test the board without the router, send the simulated packets out as UDP too:

```
pnpm bus --gateway=router                            # start listening for the router
pnpm bus --udp                                       # also broadcast the sim as the router would
pnpm bus --udp=192.168.1.255                         # or to one subnet or address
```

Replay reads SLCAN logs (`t6B0805420…` with a trailing ms stamp), plain or gzipped, from `logs/` or the parent folder.

`logs/` has chunks of the boat's Dec 10–11 logs, a file per side; start both sides together so they stay in step:

```
pnpm bus --port=replay:logs/2026-12-11-departure-port.txt.gz --stbd=replay:logs/2026-12-11-departure-stbd.txt.gz
```

| Chunk | Length | What happens |
|---|---|---|
| `2026-12-10-charge-start` | 10 min | Idle on 110 V shore power, then both chargers ramp to the BMS's 25 A |
| `2026-12-11-charge-end` | 10 min | Overnight charging stops at 86/87 %; the chargers stay on the bus at 0 A |
| `2026-12-11-departure` | 28 min | Unplugged, loads of about 45 A cycling on port, motors up, cruise at about 93 A and 1000 rpm |
| `2026-12-11-full-power` | 16 min | Cruise, then full power at about 175 A and 1200 rpm |
| `2026-12-11-port-soc-drop` | 10 min | Full power; port's SOC falls 72 → 50 % in about 70 s |
| `2026-12-11-docking` | 13 min | Throttle back, short bursts on each motor, motors off |
| `2026-12-11-afternoon-shore` | 35 min | Port's SOC jumps 50 → 69 %, then 220 V shore power on top of about 10 A of solar, chargers cycling |

There's no NMEA 2000 in them, so solar doesn't show: it only lowers the pack current. `../tools/extract_chunks.py` cuts them from the `candump -L` logs (the router logs each bus to its SD card: can4 port, can5 starboard).
