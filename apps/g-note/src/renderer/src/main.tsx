import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { useStore } from './store';
import './index.css';

const dirty = (state: ReturnType<typeof useStore.getState>) =>
    state.currentStroke !== null || state.openDocuments.some(doc => doc.isDirty);
window.api.reportUnsavedWork(dirty(useStore.getState()));
useStore.subscribe((state, previous) => {
    if (dirty(state) !== dirty(previous)) window.api.reportUnsavedWork(dirty(state));
});


ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
        <App />
    </React.StrictMode>
);
