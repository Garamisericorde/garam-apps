import { buildIcons } from '../../../tools/icons/generate.mjs'
import { readFile, copyFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
const css = await readFile(new URL('../../../packages/theme/src/tokens.css', import.meta.url), 'utf8')
const color = name => css.match(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]+)`))[1]
const outDir = fileURLToPath(new URL('../app/build/garam-icons/', import.meta.url))
await buildIcons({ outDir, accent: { from: color('accent-from'), to: color('accent-to') }, glyph: 'download', tray: false })
await copyFile(`${outDir}/icon.png`, new URL('../app/src/main/res/drawable/g_icon.png', import.meta.url))
