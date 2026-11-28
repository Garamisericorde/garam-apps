import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const keyPath = resolve(process.env.GARAM_UPDATE_KEY || resolve(root, 'tools/release/private/update-key.pem'))

export async function updatePublicKey() {
  try {
    return createPublicKey(createPrivateKey(await readFile(keyPath)))
  } catch (error) {
    if (error.code === 'ENOENT' && !process.env.GARAM_UPDATE_KEY) return null
    throw error
  }
}

export async function writeWindowsPublicKey(destination) {
  const key = await updatePublicKey()
  if (!key) return
  const { n, e } = key.export({ format: 'jwk' })
  const modulus = Buffer.from(n, 'base64url').toString('base64')
  const exponent = Buffer.from(e, 'base64url').toString('base64')
  await writeFile(destination, `<RSAKeyValue><Modulus>${modulus}</Modulus><Exponent>${exponent}</Exponent></RSAKeyValue>\n`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === 'keygen') {
    await mkdir(dirname(keyPath), { recursive: true })
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 3072 })
    await writeFile(keyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }), { flag: 'wx', mode: 0o600 })
    console.log('Created the update signing key. Back it up outside the repository.')
  } else if (process.argv[2] === 'android-key') {
    const key = await updatePublicKey()
    console.log(key?.export({ type: 'spki', format: 'der' }).toString('base64') || '')
  } else {
    const key = createPrivateKey(await readFile(keyPath))
    const windows = JSON.parse(await readFile(resolve(root, 'catalog.json'), 'utf8'))
    const payload = Buffer.from(JSON.stringify({ schemaVersion: 1, apps: [...windows.apps, ...(windows.androidApps || [])] }))
    await mkdir(resolve(root, 'release'), { recursive: true })
    await writeFile(resolve(root, 'release/updates.json'), JSON.stringify({
      payload: payload.toString('base64'),
      signature: sign('RSA-SHA256', payload, key).toString('base64'),
    }) + '\n')
    console.log('Signed release/updates.json.')
  }
}
