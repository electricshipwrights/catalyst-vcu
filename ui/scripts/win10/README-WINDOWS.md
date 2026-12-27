# VCU Display Bench — Windows 10 Package

Zero-install portable package (includes Node.js v22.24.0 win-x64).

## Quick start

1. Extract the **entire** zip archive to a folder (for example, `C:\catalyst-vcu`). Do not run the `.bat` files from inside the zip preview window.
2. Double-click one of the launchers:
   - `start.bat` — Listens for the live PCAN router (UDP `20001–20006`) and opens the full bench UI in your browser.
   - `start-display.bat` — Same live UDP mode, opens just the 320×240 display (`?display`) in your browser.
   - `start-sim.bat` — Starts with simulated port/starboard batteries (no router required). You can switch to the real router or replay logs from the UI at any time.

Keep the console window open while using the display. Close it (or press `Ctrl+C`) to stop the server.

## Windows Firewall (live UDP router)

The PCAN router broadcasts cannelloni CAN frames to UDP ports `20001–20006`. The first time you run `start.bat`, Windows Firewall may ask whether to allow `node.exe` on Private/Public networks. Allow it on the network connected to the router.

If frames still do not appear, run this once in an Administrator Command Prompt:

```cmd
netsh advfirewall firewall add rule name="VCU CAN Router UDP" dir=in action=allow protocol=UDP localport=20001-20006
```

If your machine has multiple network adapters (e.g. Wi-Fi + Ethernet), make sure the PCAN router's subnet is reachable on the Ethernet adapter and Windows has that network set to Private if the firewall rule is scoped to Private.

## Command-line options

You can pass flags to `start.bat` / `start-sim.bat` from Command Prompt:

```cmd
start.bat --http-port=8080          Use a different web port (default: 5190)
start-sim.bat --udp                 Also broadcast simulated frames to UDP 20001-20006
start-sim.bat --udp=192.168.1.255   Broadcast to a specific subnet/address
```

## Replay logs

Sample Dec 10–11 SLCAN logs are included in `app\logs\`. Switch a side to **replay** in the bench UI (in Simulation mode). To add your own logs, drop `.txt`, `.log`, `.slcan`, or `.gz` files into `app\logs\`.

Note: `candump` (SocketCAN) is Linux-only and is not available on Windows.

## Renderers

Both the React display and the Slint WebAssembly display (exact pixels from the CoreMP135 hardware renderer) are included. Switch between them with the **renderer** toggle in the bench toolbar.

## Troubleshooting

- **Port 5190 already in use:** close any other running `start.bat` window, or run with `--http-port=5191`.
- **Browser does not open automatically:** open `http://localhost:5190/` manually.
- **Web app shows no server connection:** make sure the console window is still running.
