# Gateway → display

The gateway is a PEAK PCAN-Router Pro FD running the firmware in [`pcan-can-eth-gateway-main/`](pcan-can-eth-gateway-main/README.md). It broadcasts every frame on CAN*n* as UDP to `255.255.255.255:20000+n` in the [cannelloni](https://github.com/mguentner/cannelloni) format, and logs all buses to its SD card. The display listens and decodes the frames itself.

## Buses

| Bus | Port | Bitrate | What's on it | Display side |
|---|---|---|---|---|
| CAN1 | 20001 | 500k + FD | Gateway firmware loading | — |
| CAN2 | 20002 | 500k + FD | Unused (silent in the Dec 10–11 logs) | — |
| CAN3 | 20003 | 500k + FD | Unused (silent in the Dec 10–11 logs) | — |
| CAN4 | 20004 | 250k | Port Orion BMS, Elcon charger (0xE7), motor controller | port |
| CAN5 | 20005 | 250k | Starboard Orion BMS, Elcon charger (0xE5), motor controller, helm | starboard |
| CAN6 | 20006 | 250k | NMEA 2000, all four MPPTs (silent in the Dec 10–11 logs) | by allocation |

The mapping lives in `ui/shared/gateway.ts` (`GATEWAY_BUSES`).

## Frames the display uses

| Bus | Frame | For | Stale after |
|---|---|---|---|
| 4, 5 | `0x6B0` Orion pack status | Current, voltage, SOC | 2 s → NO DATA |
| 4, 5 | `0x6B1` Orion limits | DCL, CCL, temperatures | 2 s |
| 4, 5 | `0x423` motor DC bus | Propulsion current | 5 s → load counted as house |
| 6 | PGN 127508 from sources 0x22–0x25 | Solar per MPPT 1–4 | 5 s → MPPT off |
| 6 | PGN 127508 from 0x30 / 0x31 (assumed) | Inverter current, port / starboard | 5 s → counted as base load |
| 6 | PGN 127508 from 0x32 / 0x33 (assumed) | Heater current, port / starboard | 5 s → counted as base load |
| 4, 5 | `0x18FF50E7` (port), `0x18FF50E5` (starboard) Elcon status | Charging current, shore power | 2 s → unplugged |
| 4, 5 | `0x18000001` Elcon slave module, register `0x765E` ([ELCON.md](ELCON.md)) | Shore supply: 120 V (≈ 140–152), 240 V (400), no AC (0 or 1) | 2 s → not shown |

## Assumed for now

- **Shore supply labels:** register `0x765E` only tells low line from high line; the display calls them 120V and 240V, North American shore power. Each Elcon's two modules talk on its bus with fixed IDs (`0x18000000`–`02`), so the two chargers can't share a bus.
- **MPPT 1–4** are NMEA 2000 sources 0x22–0x25. Addresses can change after an address claim, so the NAME (PGN 60928) is the robust key.
- **Inverter and heater** (cooking and heating) report on CAN6, one of each per side, as PGN 127508 with the current they draw. The device, PGN, addresses and sides are all placeholders. The display shows them as parts of the house load; the rest is "base".
- **MPPT allocation** is TBD. The display assumes 2/2 (MPPT 1–2 port, 3–4 starboard) unless it receives `0x7F0` (one byte per MPPT: 0 none, 1 port, 2 starboard), which the bench sends on a made-up bus 255.

## Bench

The bus server stands in for the router: it puts each simulated side's frames on its gateway bus and sends cannelloni packets over the `/bus` WebSocket as binary messages (bus number, then the packet). The page reads them once (`ui/src/bus.ts`) and hands them to both displays (React, and Slint in the browser) and the bench's frame logs. Built for a static host, the page makes the same packets itself. `pnpm bus --gateway=router` listens to the real router instead, and `pnpm bus --udp` broadcasts the simulation as the router would (see `ui/README.md`).

## Open questions

- [x] Which gateway buses are the chargers on? CAN4 (port, 0xE7) and CAN5 (starboard, 0xE5), with their BMS and motor controller.
- [x] `0x423`: DC current (0.1 A, signed LE) and voltage (0.01 V, LE). `0x223` starts with RPM (signed LE).
- [x] Show the shore supply from the Elcon's register `0x765E` ([ELCON.md](ELCON.md)): 120V or 240V under the plug.
- [ ] Is CAN6 (NMEA 2000) connected? It was silent in the Dec 10–11 logs.
- [ ] Do the Victron MPPTs send PGN 127508 on CAN6? A short CAN6 capture would confirm.
- [ ] MPPT allocation: how it's decided, where the display learns it, and which unit is MPPT 1–4.
- [ ] Is negative motor current regen or sensor offset? Oct 6 dips to −6 A on both motors.
- [ ] Inverter and heater: which models, are they on CAN6 (or on any bus), and which PGN and side? A Victron inverter on VE.Can/NMEA 2000 usually reports DC current.
