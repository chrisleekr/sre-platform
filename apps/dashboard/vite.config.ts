import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const ENTRY = '<script type="module" src="/src/main.tsx"></script>';
const RUNTIME_CONFIG = '<script src="/runtime-config.js"></script>';

// The demo swaps the HTML entry so the production module graph never references demo code.
function demoEntry(): Plugin {
  return {
    name: 'sre-demo-entry',
    transformIndexHtml: {
      order: 'pre',
      handler(html) {
        if (!html.includes(ENTRY) || !html.includes(RUNTIME_CONFIG))
          throw new Error('index.html changed: update demoEntry in vite.config.ts');
        // Pages has no container server, so there is no runtime config file to load.
        return html
          .replace(RUNTIME_CONFIG, '')
          .replace(ENTRY, '<script type="module" src="/src/demo/main.tsx"></script>');
      },
    },
  };
}

export default defineConfig(({ mode }) => ({
  plugins: [react(), tailwindcss(), mode === 'demo' && demoEntry()],
  server: { port: 45173, strictPort: true },
  // Load VITE_* from the monorepo-root .env. Vite's envDir defaults to the app
  // dir; Turbo runs vite with cwd apps/dashboard, so without this the root .env
  // is invisible. Only VITE_-prefixed keys are exposed to the client.
  envDir: '../../',
}));
