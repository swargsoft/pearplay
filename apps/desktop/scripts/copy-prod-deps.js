// Copies the production dependency closure of the desktop app (and its
// workspace package @pearplay/core) into the packaged app's node_modules.
//
// npm workspaces hoist dependencies to the repo-root node_modules, so
// electron-packager (which only copies apps/desktop) would otherwise ship
// an app without any runtime dependencies.

const fs = require('fs')
const path = require('path')

const DESKTOP_DIR = path.join(__dirname, '..')
const REPO_ROOT = path.resolve(DESKTOP_DIR, '../..')
const CORE_DIR = path.join(REPO_ROOT, 'packages/core')

function readDeps(pkgDir) {
  const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'))
  return Object.keys({
    ...pkg.dependencies,
    ...pkg.optionalDependencies
  })
}

// Resolve a package directory the same way Node does: walk up node_modules
// from the requiring package, then fall back to the repo root.
function resolvePackageDir(name, fromDir) {
  let dir = fromDir
  while (true) {
    const candidate = path.join(dir, 'node_modules', name)
    if (fs.existsSync(path.join(candidate, 'package.json'))) {
      return fs.realpathSync(candidate)
    }
    if (dir === REPO_ROOT) break
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  const rootCandidate = path.join(REPO_ROOT, 'node_modules', name)
  if (fs.existsSync(path.join(rootCandidate, 'package.json'))) {
    return fs.realpathSync(rootCandidate)
  }
  return null
}

function copyProdDeps(buildPath) {
  const destRoot = path.join(buildPath, 'node_modules')
  fs.mkdirSync(destRoot, { recursive: true })

  const visited = new Set()
  const queue = [DESKTOP_DIR, CORE_DIR]
  let copied = 0
  let missing = 0

  while (queue.length > 0) {
    const pkgDir = queue.shift()
    if (visited.has(pkgDir)) continue
    visited.add(pkgDir)

    for (const name of readDeps(pkgDir)) {
      const src = resolvePackageDir(name, pkgDir)
      if (!src) {
        // Optional dependency not installed for this platform — fine.
        missing++
        continue
      }

      const rel = path.relative(path.join(REPO_ROOT, 'node_modules'), src)
      const dest = rel.startsWith('..')
        ? path.join(destRoot, name)
        : path.join(destRoot, rel)

      if (!fs.existsSync(dest)) {
        fs.mkdirSync(path.dirname(dest), { recursive: true })
        const platformArch = `${process.platform}-${process.arch}`
        fs.cpSync(src, dest, {
          recursive: true,
          dereference: true,
          // Drop .bin shims and native prebuilds for other platforms/arches.
          filter: (p) => {
            if (path.basename(p) === '.bin') return false
            const rel = path.relative(src, p)
            const segs = rel.split(path.sep)
            const prebuildsIdx = segs.indexOf('prebuilds')
            if (prebuildsIdx !== -1 && segs.length > prebuildsIdx + 1) {
              const target = segs[prebuildsIdx + 1]
              if (/^(darwin|linux|win32|android|ios)-/.test(target) && target !== platformArch) {
                return false
              }
            }
            return true
          }
        })
        copied++
      }

      queue.push(src)
    }
  }

  console.log(`[copy-prod-deps] copied ${copied} packages into ${destRoot}${missing ? ` (${missing} optional/missing skipped)` : ''}`)
}

module.exports = { copyProdDeps }

if (require.main === module) {
  const target = process.argv[2]
  if (!target) {
    console.error('usage: node copy-prod-deps.js <buildPath>')
    process.exit(1)
  }
  copyProdDeps(target)
}
