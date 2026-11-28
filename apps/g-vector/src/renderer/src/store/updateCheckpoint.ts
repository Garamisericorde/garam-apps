import type { Doc, LayerId } from '../doc/types'
import { useEditor } from './editor'

type Checkpoint = { doc: Doc; activeLayer: LayerId; past: Doc[]; future: Doc[] }

async function checkpoint(mode: IDBTransactionMode, value?: Checkpoint): Promise<Checkpoint | undefined> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open('g-vector-updates', 1)
    open.onupgradeneeded = () => { open.result.createObjectStore('session') }
    open.onsuccess = () => resolve(open.result)
    open.onerror = () => reject(open.error)
  })
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('session', mode)
      const store = tx.objectStore('session')
      const request = value ? store.put(value, 'editor') : store.get('editor')
      if (!value && mode === 'readwrite') store.delete('editor')
      tx.oncomplete = () => resolve(value ? undefined : request.result as Checkpoint | undefined)
      tx.onabort = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

export async function saveUpdateCheckpoint(): Promise<void> {
  const { doc, preview, activeLayer, past, future } = useEditor.getState()
  if (preview || useEditor.getState().penDraft) throw new Error('Editing gesture in progress.')
  await checkpoint('readwrite', { doc, activeLayer, past, future })
}

export async function restoreUpdateCheckpoint(): Promise<void> {
  const value = await checkpoint('readwrite')
  if (value?.doc.layers.length) useEditor.setState(value)
}
