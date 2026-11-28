import { cp, readFile, writeFile, readdir, rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
const root = fileURLToPath(new URL('../', import.meta.url))
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
const pluginTarget = join(root, 'vendor/vencord/src/userplugins/profilePresets')
// Replace only this generated plugin copy so removed helpers cannot survive a rebuild.
if (pluginTarget !== join(root, 'vendor', 'vencord', 'src', 'userplugins', 'profilePresets')) throw new Error('Unexpected plugin build path')
await rm(pluginTarget, { recursive: true, force: true })
await cp(join(root, 'plugin'), pluginTarget, { recursive: true })
const vendor = join(root, 'vendor/vencord')
const requireVendor = createRequire(join(vendor, 'package.json'))
const ts = requireVendor('typescript')
const config = ts.readConfigFile(join(vendor, 'tsconfig.json'), ts.sys.readFile)
if (config.error) throw new Error('Could not read Vencord type-check configuration')
config.config.compilerOptions.paths.electron = ['./node_modules/standalone-electron-types']
await writeFile(join(vendor, 'tsconfig.garam.json'), JSON.stringify(config.config, null, 2))
execFileSync(process.execPath, [join(vendor, 'node_modules/typescript/bin/tsc'), '--noEmit', '--skipLibCheck', '-p', 'tsconfig.garam.json'], { cwd: vendor, stdio: 'inherit' })
execFileSync(process.execPath, ['--require=./scripts/suppressExperimentalWarnings.js', 'scripts/build/build.mjs', '--disable-updater'], { cwd: join(root, 'vendor/vencord'), stdio: 'inherit', env: { ...process.env, VENCORD_HASH: 'garam-' + pkg.version, VENCORD_REMOTE: 'Garamisericorde/garam-apps' } })
const resources = join(root, 'resources/vencord')
const files = {}
for (const file of await readdir(join(root, 'vendor/vencord/dist'))) {
  if (!/^(patcher|preload|renderer)\.(js|css)(\.LEGAL\.txt)?$/.test(file)) continue
  await cp(join(root, 'vendor/vencord/dist', file), join(resources, file))
}
for (const file of await readdir(resources)) {
  if (!file.endsWith('.map')) files[file] = createHash('sha256').update(await readFile(join(resources, file))).digest('hex').toUpperCase()
}
await writeFile(join(root, 'resources/manifest.json'), JSON.stringify({ build: 'G-Presets custom build', version: pkg.version, vencordVersion: '1.15.10', files }, null, 2) + '\n')
