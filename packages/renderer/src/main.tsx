import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/geist';
import '@fontsource-variable/geist-mono';
import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import './assets/fonts/symbols-nerd-font.css';
import './index.css';
import { App } from './App';
import { applyRendererPlatformAttribute } from './utils/platform';

applyRendererPlatformAttribute();
if (typeof document !== 'undefined' && typeof document.fonts?.load === 'function') {
  void Promise.resolve(
    document.fonts.load("400 14px 'Symbols Nerd Font Mono'", '\ue0a0'),
  ).catch(() => {
    // Non-blocking warm-load; terminal loadingdone listener still handles lazy loads.
  });
}

const container = document.getElementById('root');
if (!container) {
  throw new Error('Root element #root not found');
}

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
