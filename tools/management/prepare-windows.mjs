import { copyFile, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeWindowsPublicKey } from '../release/sign-updates.mjs'

export async function prepareWindowsManagement(destination) {
  await mkdir(destination, { recursive: true })
  for (const name of ['agent.ps1', 'management-core.ps1', 'run-scheduled-agent.js']) {
    await copyFile(fileURLToPath(new URL(`./windows/${name}`, import.meta.url)), join(destination, name))
  }
  const publicKey = join(destination, 'update-key.xml')
  await rm(publicKey, { force: true })
  await writeWindowsPublicKey(publicKey)
}
