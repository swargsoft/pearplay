const { version } = require('./package.json')
const { copyProdDeps } = require('./scripts/copy-prod-deps')

module.exports = {
  packagerConfig: {
    asar: false,
    name: 'PearPlay',
    executableName: 'pearplay',
    appVersion: version,
    icon: 'assets/icon',
    // macOS privacy usage descriptions — required for local network
    // (LAN / Hyperswarm UDP) and Bluetooth access in packaged builds.
    extendInfo: {
      NSLocalNetworkUsageDescription: 'PearPlay discovers and connects to nearby devices on your local network to sync music playback.',
      NSBluetoothAlwaysUsageDescription: 'PearPlay uses Bluetooth to connect nearby devices for synced music playback.',
      NSBluetoothPeripheralUsageDescription: 'PearPlay uses Bluetooth to connect nearby devices for synced music playback.'
    },
    // Workspace dependencies are hoisted to the repo-root node_modules, so
    // electron-packager (which only copies apps/desktop) would miss them.
    // Copy the production dependency closure into the packaged app.
    afterPrune: [({ buildPath }) => copyProdDeps(buildPath)],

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
      // macOS → .dmg
      name: '@electron-forge/maker-dmg',
      platforms: ['darwin'],
      config: {
        name: `pearplay.mac.${version}`,
        format: 'ULFO',
      },
    },
    {
      // Linux → .zip
      name: '@electron-forge/maker-zip',
      platforms: ['linux'],
      config: {
        name: `pearplay.linux.${version}`,
      },
    },
    {
      // Windows → .exe (Squirrel installer)
      name: '@electron-forge/maker-squirrel',
      platforms: ['win32'],
      config: {
        name: 'pearplay',
        setupExe: `pearplay.windows.${version}.exe`,
        noMsi: true,

        // ── Windows signing ───────────────────────────────────────────────
        // Uncomment when WINDOWS_CERTIFICATE + WINDOWS_CERTIFICATE_PASSWORD
        // secrets are set in GitHub.
        //
        // certificateFile: process.env.WINDOWS_CERT_PATH,
        // certificatePassword: process.env.WINDOWS_CERTIFICATE_PASSWORD,
      },
    },
  ],
}
