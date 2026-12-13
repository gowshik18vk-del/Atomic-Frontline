import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

const useExternalRelay = process.env.MULTIPLAYER_EXTERNAL === '1';
const externalProxy = useExternalRelay
  ? { '/multiplayer': { target: 'ws://127.0.0.1:8081', ws: true }, '/api': 'http://127.0.0.1:8081' }
  : undefined;

function multiplayerPlugin() {
  if (useExternalRelay) return null;
  return {
    name: 'atomic-frontline-multiplayer',
    configureServer(server) {
      if (server.httpServer) {
        const modPromise = import('./server/multiplayer.js')
          .then((mod) => {
            mod.attachMultiplayer(server.httpServer);
            return mod;
          })
          .catch((err) => { console.warn('[Multiplayer Plugin] Server hook warning:', err.message); return null; });
        server.middlewares.use(async (req, res, next) => {
          if (req.url && /^\/play(\?|$)/.test(req.url)) {
            req.url = req.url.replace(/^\/play/, '/play.html');
          }
          if (req.url && (req.url.startsWith('/api') || req.url.startsWith('/downloads/'))) {
            const mod = await modPromise;
            if (mod?.handleApi) return mod.handleApi(req, res).catch(next);
          }
          next();
        });
      }
    },
    configurePreviewServer(server) {
      if (server.httpServer) {
        const modPromise = import('./server/multiplayer.js')
          .then((mod) => {
            mod.attachMultiplayer(server.httpServer);
            return mod;
          })
          .catch((err) => { console.warn('[Multiplayer Plugin] Preview server hook warning:', err.message); return null; });
        server.middlewares.use(async (req, res, next) => {
          if (req.url && /^\/play(\?|$)/.test(req.url)) {
            req.url = req.url.replace(/^\/play/, '/play.html');
          }
          if (req.url && (req.url.startsWith('/api') || req.url.startsWith('/downloads/'))) {
            const mod = await modPromise;
            if (mod?.handleApi) return mod.handleApi(req, res).catch(next);
          }
          next();
        });
      }
    }
  };
}

// Perf (docs/PERF.md): vendor code is split into separately cacheable chunks that download in parallel
// (three / post FX / physics+nav); game code stays small so most edits only invalidate one chunk.
const VENDOR = [
  ['rapier', /@dimforge/],
  ['three', /node_modules\/three\//],
  ['postfx', /node_modules\/(postprocessing|n8ao)\//],
  ['nav', /@recast-navigation/],
  ['vendor', /node_modules\//],
];

export default defineConfig({
  base: './',
  plugins: [react(), tailwindcss(), multiplayerPlugin()].filter(Boolean),
  server: { host: '0.0.0.0', strictPort: true, port: 5173, ...(externalProxy ? { proxy: externalProxy } : {}), hmr: process.env.NO_HMR ? false : true, watch: process.env.NO_HMR ? { ignored: ['**/*'] } : undefined },
  preview: { host: '0.0.0.0', port: 5173, strictPort: true, allowedHosts: true, ...(externalProxy ? { proxy: externalProxy } : {}) },
  build: {
    target: 'es2022', chunkSizeWarningLimit: 4000, assetsInlineLimit: 0,
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
        play: resolve(__dirname, 'play.html'),
      },
      output: {
        codeSplitting: { groups: VENDOR.map(([name, test], i) => ({ name, test, priority: VENDOR.length - i })) },
      },
    },
  },
  optimizeDeps: { exclude: ['@dimforge/rapier3d-compat', '@recast-navigation/core', '@recast-navigation/wasm'] },
});
