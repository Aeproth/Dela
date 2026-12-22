import React from 'react';
import ReactDOM from 'react-dom/client';
import './styles/tokens.css';
import './styles/global.css';
import './styles/studio.css';
import './styles/social.css';
import { App } from './App.js';
import { StickyOverlayWindow } from './components/overlay/StickyOverlayWindow.js';
import { applyThemeToDocument, loadSavedTheme } from './lib/theme.js';

applyThemeToDocument(loadSavedTheme());

const params = new URLSearchParams(window.location.search);
const isStickyOverlay = params.get('window') === 'sticky-overlay';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {isStickyOverlay ? <StickyOverlayWindow /> : <App />}
  </React.StrictMode>,
);
