import { readFile, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

const fromHere = (path: string) => fileURLToPath(new URL(path, import.meta.url));

const licenses = {
  'three.txt': '../web/vendor/THREE-LICENSE.txt',
  'vue.txt': './node_modules/vue/LICENSE',
  'tauri-apache.txt': './node_modules/@tauri-apps/api/LICENSE-APACHE-2.0',
  'tauri-mit.txt': './node_modules/@tauri-apps/api/LICENSE-MIT',
};

export default defineConfig({
  plugins: [vue(), {
    name: 'art-j-preview',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/art-j', (request, response, next) => {
        const path = request.url?.split('?')[0] ?? '';
        if (!/^\/(?:jumps\/(?:storm|yoruichi|yoruichi_cat)\/[a-z_]+\.json|looks\/(?:storm|yoruichi|yoruichi_cat)\/full\/(?:still\.png|edge1\.png|edge2\.png|life\/edge_2\.png|jumps\/[a-z_]+\/j_\d+\.png))$/.test(path)) return next();
        readFile(fromHere(`../artifacts/art-j-preview${path}`), (error, data) => {
          if (error) { response.statusCode = 404; response.end(); return; }
          response.setHeader('Content-Type', path.endsWith('.json') ? 'application/json' : 'image/png');
          response.end(data);
        });
      });
    },
  }, {
    name: 'bundle-licenses',
    apply: 'build',
    generateBundle() {
      for (const [fileName, source] of Object.entries(licenses)) {
        this.emitFile({ type: 'asset', fileName: `licenses/${fileName}`, source: readFileSync(fromHere(source)) });
      }
    },
  }],
  clearScreen: false,
  optimizeDeps: { noDiscovery: true },
  server: {
    host: '127.0.0.1',
    port: 1420,
    strictPort: true,
    watch: { ignored: ['**/src-tauri/**'] },
    fs: { allow: [fromHere('.'), fromHere('../web')] },
  },
  build: {
    target: 'safari15',
    // The local manifests are fetched on demand. Keep their URLs same-origin
    // so the packaged WebView can resolve small catalogs under connect-src.
    assetsInlineLimit: (path) => path.endsWith('.json') ? false : undefined,
    rollupOptions: { input: { main: fromHere('index.html'), overlay: fromHere('overlay.html'), utterance: fromHere('utterance.html') } },
  },
});
