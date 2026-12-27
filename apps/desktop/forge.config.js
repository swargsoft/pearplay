const { version } = require('./package.json')

module.exports = {
  packagerConfig: {
    asar: false,
    name: 'PearPlay',
    executableName: 'pearplay',
    // embed version so artifact rename script can read it
    appVersion: version,
  },
  makers: [
    {
      // macOS: .dmg
      name: '@electron-forge/maker-dmg',
      platforms: ['darwin'],
      config: {
        name: `pearplay.mac.${version}`,
        format: 'ULFO',
      },
    },
    {
      // macOS + Linux: .zip (also used for linux tar fallback)
      name: '@electron-forge/maker-zip',
      platforms: ['linux'],
      config: {
        name: `pearplay.linux.${version}`,
      },
    },
    {
      // Windows: .exe installer via Squirrel
      name: '@electron-forge/maker-squirrel',
      platforms: ['win32'],
      config: {
        name: 'pearplay',
        setupExe: `pearplay.windows.${version}.exe`,
        setupIcon: undefined, // add path to .ico if you have one
        noMsi: true,
      },
    },
  ],
}
