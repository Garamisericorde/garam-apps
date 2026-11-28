import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
const source = await readFile(new URL('../../../packages/theme/src/tokens.css', import.meta.url), 'utf8')
const names = { g_bg: 'bg', g_surface: 'bg-surface', g_border: 'border', g_text: 'text', g_muted: 'text-muted', g_accent: 'accent-from', g_accent_to: 'accent-to', g_success: 'success', g_warning: 'warning', g_danger: 'danger', g_elevated: 'bg-elevated' }
const colors = Object.entries(names).map(([name, token]) => {
  const color = source.match(new RegExp(`--${token}:\\s*(#[0-9a-fA-F]+)`))?.[1]
  if (!color) throw new Error(`Missing shared color: ${token}`)
  return `    <color name="${name}">${color}</color>`
})
await writeFile(new URL('../app/src/main/res/values/g_theme.xml', import.meta.url), `<!-- Generated from packages/theme/src/tokens.css. -->\n<resources>\n${colors.join('\n')}\n</resources>\n`)
