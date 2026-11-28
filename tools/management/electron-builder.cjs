exports.default = async function beforePack(context) {
  const { join } = require('node:path')
  const { prepareWindowsManagement } = await import('./prepare-windows.mjs')
  await prepareWindowsManagement(join(context.packager.info.appDir, 'out', 'garam-management'))
}
