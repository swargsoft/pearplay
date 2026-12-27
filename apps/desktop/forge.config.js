const fs = require('fs')
const path = require('path')
const { version } = require('./package.json')
const { copyProdDeps } = require('./scripts/copy-prod-deps')

// ── copyHoistedDeps ───────────────────────────────────────────────────────────
// electron-forge only packages apps/desktop. In a monorepo all prod deps are
// hoisted to the root node_modules and are invisible to the packaged app.
// Copy the production dependency closure into the packaged app, trimming
// native prebuilds for other platforms/arches.
function copyHoistedDeps({ buildPath }) {
  copyProdDeps(buildPath)
}

// ── nameBackEnd ───────────────────────────────────────────────────────────────
// Renames the bare-sidecar binary from the generic name 'bare' to 'PearPlay'
// (darwin) / 'PearPlay.exe' (win32) inside the packaged build, then patches
// bare-sidecar's package.json import map to point at the new name.
//
// This is the same technique mirall uses. Without it macOS sees an unknown
// binary called 'bare' and silently blocks all its TCP/UDP — no firewall
// prompt, no error. With the app's own name the OS shows the proper
// "Do you want PearPlay to accept incoming connections?" dialog.
function nameBackEnd({ buildPath, platform }) {
  const PUBLISHED_NAME = 'bare'
  const renamed = platform === 'win32' ? 'PearPlay.exe' : 'PearPlay'

  const sidecar  = path.join(buildPath, 'node_modules', 'bare-sidecar')
  const prebuilds = path.join(sidecar, 'prebuilds')
  if (!fs.existsSync(prebuilds)) {
    console.warn('[nameBackEnd] bare-sidecar prebuilds not found — skipping')
    return
  }

  const dirs = fs.readdirSync(prebuilds).filter(d => d.startsWith(platform + '-'))
  let named = 0
  for (const dir of dirs) {
    const src  = path.join(prebuilds, dir, PUBLISHED_NAME)
    const dest = path.join(prebuilds, dir, renamed)
    if (fs.existsSync(src)) { fs.renameSync(src, dest); named++ }
  }
  if (named === 0) {
    console.warn('[nameBackEnd] no bare binary found to rename for', platform)
    return
  }

  // Patch bare-sidecar's package.json import map so it still resolves #bare
  const pkgPath = path.join(sidecar, 'package.json')
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
  const patchEntry = (entry) => {
    if (typeof entry === 'string') return entry.replace(new RegExp(`/${PUBLISHED_NAME}$`), `/${renamed}`)
    if (Array.isArray(entry)) return entry.map(patchEntry)
    return Object.fromEntries(Object.entries(entry).map(([k, v]) => [k, patchEntry(v)]))
  }
  const map = pkg.imports?.['#bare']?.[platform]
  if (map) {
    pkg.imports['#bare'][platform] = patchEntry(map)
    fs.unlinkSync(pkgPath)
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n')
    console.log(`[nameBackEnd] renamed bare → ${renamed} and patched import map (${named} arch)`)
  }
}

module.exports = {
  packagerConfig: {
    asar: false,
    name: 'PearPlay',
    executableName: 'pearplay',
    appVersion: version,
    icon: 'assets/icon',
    extendInfo: {
      NSLocalNetworkUsageDescription: 'PearPlay discovers and connects to nearby devices on your local network to sync music playback.',
      NSBluetoothAlwaysUsageDescription: 'PearPlay uses Bluetooth to connect nearby devices for synced music playback.',
      NSBluetoothPeripheralUsageDescription: 'PearPlay uses Bluetooth to connect nearby devices for synced music playback.',
    },
    afterCopy: [copyHoistedDeps, nameBackEnd],

    // ── macOS signing ──────────────────────────────────────────────────────
    // Uncomment when APPLE_CERTIFICATE + APPLE_ID secrets are set in GitHub.
    // Requires: @electron/osx-sign  (npm i -D @electron/osx-sign)
    //           @electron/notarize  (npm i -D @electron/notarize)
    //
    // osxSign: {
    //   identity: 'Developer ID Application: Your Name (TEAMID)',
    //   hardenedRuntime: true,
    //   entitlements: 'entitlements.plist',
    //   entitlementsInherit: 'entitlements.plist',
    //   gatekeeperAssess: false,
    // },
    // osxNotarize: {
    //   tool: 'notarytool',
    //   appleId: process.env.APPLE_ID,
    //   appleIdPassword: process.env.APPLE_ID_PASSWORD,
    //   teamId: process.env.APPLE_TEAM_ID,
    // },
  },

  makers: [
    {
      name: '@electron-forge/maker-dmg',
      platforms: ['darwin'],
      config: { name: `pearplay.mac.${version}`, format: 'ULFO' },
    },
    {
      name: '@electron-forge/maker-zip',
      platforms: ['linux'],
      config: { name: `pearplay.linux.${version}` },
    },
    {
      name: '@electron-forge/maker-squirrel',
      platforms: ['win32'],
      config: {
        name: 'pearplay',
        setupExe: `pearplay.windows.${version}.exe`,
        noMsi: true,
        // ── Windows signing ───────────────────────────────────────────────
        // certificateFile: process.env.WINDOWS_CERT_PATH,
        // certificatePassword: process.env.WINDOWS_CERTIFICATE_PASSWORD,
      },
    },
  ],
}
