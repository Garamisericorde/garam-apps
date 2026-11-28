import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@garam/theme/all.css'
import '@garam/theme/accent-violet.css'
import '@garam/ui/styles.css'
import './styles/index.css'
import { App } from './ui/App'
import { restoreUpdateCheckpoint, saveUpdateCheckpoint } from './store/updateCheckpoint'


const container = document.getElementById('root')
if (!container) throw new Error('Root element missing from index.html')

window.api.app.onUpdateCheckpoint(saveUpdateCheckpoint)
void restoreUpdateCheckpoint().catch((error) => {
  console.error('Could not restore the update checkpoint', error)
}).finally(() => {
  createRoot(container).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
  window.api.app.reportUnsavedWork(false)
})
