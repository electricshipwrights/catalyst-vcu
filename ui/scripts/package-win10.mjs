// Packages the VCU display bench as a zero-install portable Windows 10 zip:
// bundled HTTP + WebSocket + UDP router server, built React + Slint WASM UI,
// sample replay logs, CRLF .bat launchers, and a portable Node.js win-x64 runtime.
//
// Prerequisites: run `pnpm build:wasm && pnpm build` in ui/ first.
// Usage: node scripts/package-win10.mjs [--out=path/to/output.zip]

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'

const NODE_VERSION = 'v22.24.0'
const NODE_ZIP_NAME = `node-${NODE_VERSION}-win-x64.zip`
const NODE_ZIP_URL = `https://nodejs.org/dist/${NODE_VERSION}/${NODE_ZIP_NAME}`
const NODE_ZIP_SHA256 = '4263b6f719b291ceec663d4416100e745429f3981e76eb97d362409e635e3366'

const uiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = path.resolve(uiRoot, '..')
const win10Dir = path.join(uiRoot, 'scripts', 'win10')
const distDir = path.join(uiRoot, 'dist')
const logsDir = path.join(uiRoot, 'logs')

const outArg = process.argv.find((a) => a.startsWith('--out='))
const outZip = path.resolve(outArg ? outArg.slice('--out='.length) : path.join(repoRoot, 'catalyst-vcu-win10.zip'))

if (!existsSync(path.join(distDir, 'index.html'))) {
  throw new Error('ui/dist/index.html not found; run `pnpm build:wasm && pnpm build` first')
}

function findEsbuild() {
  const candidates = [
    path.join(uiRoot, 'node_modules', '.bin', process.platform === 'win32' ? 'esbuild.cmd' : 'esbuild'),
    path.join(
      uiRoot,
      'node_modules',
      '.pnpm',
      'node_modules',
      '.bin',
      process.platform === 'win32' ? 'esbuild.cmd' : 'esbuild',
    ),
  ]
  return candidates.find((p) => existsSync(p)) ?? 'esbuild'
}

function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

async function ensureNodeZip() {
  const cacheZip = path.join(os.tmpdir(), NODE_ZIP_NAME)
  if (existsSync(cacheZip) && sha256File(cacheZip) === NODE_ZIP_SHA256) {
    console.log(`Using cached ${NODE_ZIP_NAME}`)
    return cacheZip
  }
  console.log(`Downloading ${NODE_ZIP_URL}...`)
  const res = await fetch(NODE_ZIP_URL)
  if (!res.ok || !res.body) throw new Error(`Failed to download Node.js: HTTP ${res.status}`)
  await pipeline(Readable.fromWeb(res.body), createWriteStream(cacheZip))
  const digest = sha256File(cacheZip)
  if (digest !== NODE_ZIP_SHA256) {
    rmSync(cacheZip, { force: true })
    throw new Error(`SHA-256 mismatch for ${NODE_ZIP_NAME}: got ${digest}, expected ${NODE_ZIP_SHA256}`)
  }
  console.log(`Verified SHA-256 for ${NODE_ZIP_NAME}`)
  return cacheZip
}

function writeCrlf(src, dest) {
  const text = readFileSync(src, 'utf8').replace(/\r\n/g, '\n').replace(/\n/g, '\r\n')
  writeFileSync(dest, text, 'utf8')
}

const nodeZip = await ensureNodeZip()

const stagingRoot = path.join(os.tmpdir(), `catalyst-vcu-win10-build-${process.pid}`)
const pkgDir = path.join(stagingRoot, 'catalyst-vcu-win10')
rmSync(stagingRoot, { recursive: true, force: true })
mkdirSync(path.join(pkgDir, 'node'), { recursive: true })
mkdirSync(path.join(pkgDir, 'app'), { recursive: true })

try {
  // 1. Bundle serve.ts + ws into a single CJS file
  console.log('Bundling app/server.cjs...')
  execFileSync(
    findEsbuild(),
    [
      path.join(win10Dir, 'serve.ts'),
      '--bundle',
      '--platform=node',
      '--target=node22',
      '--format=cjs',
      `--outfile=${path.join(pkgDir, 'app', 'server.cjs')}`,
      '--log-level=warning',
    ],
    {
      stdio: 'inherit',
      env: { ...process.env, NODE_PATH: path.join(uiRoot, 'node_modules') },
    },
  )

  // 2. Copy frontend build and replay logs
  console.log('Copying dist/ and logs/...')
  cpSync(distDir, path.join(pkgDir, 'app', 'dist'), { recursive: true })
  if (existsSync(logsDir)) cpSync(logsDir, path.join(pkgDir, 'app', 'logs'), { recursive: true })

  // 3. Extract only node.exe and LICENSE from the official Node.js archive
  console.log('Extracting node.exe and LICENSE...')
  const prefix = `node-${NODE_VERSION}-win-x64`
  execFileSync('unzip', ['-j', '-q', nodeZip, `${prefix}/node.exe`, `${prefix}/LICENSE`, '-d', path.join(pkgDir, 'node')], {
    stdio: 'inherit',
  })

  // 4. Write Windows CRLF launchers and README
  for (const name of ['start.bat', 'start-display.bat', 'start-sim.bat', 'README-WINDOWS.md']) {
    writeCrlf(path.join(win10Dir, name), path.join(pkgDir, name))
  }

  // 5. Create zip archive
  console.log(`Creating ${outZip}...`)
  rmSync(outZip, { force: true })
  execFileSync('zip', ['-r', '-q', outZip, 'catalyst-vcu-win10'], {
    cwd: stagingRoot,
    stdio: 'inherit',
  })
  console.log(`Done: ${outZip}`)
} finally {
  rmSync(stagingRoot, { recursive: true, force: true })
}
