import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
// @ts-expect-error: a plain JavaScript module, shared with the page generator.
import { BASE, LANGS, REPOSITORY } from './scripts/site.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const wasmFiles = ['irodori-mt.js', 'irodori-mt.wasm', 'irodori-st.js', 'irodori-st.wasm'];
const isolation = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' };

/** The runtime from native/wasm/build.sh, served and emitted under wasm/<hash of its files>/. */
function wasm(): Plugin {
  const dir = path.join(root, 'wasm');
  const hash = createHash('sha256');
  for (const f of wasmFiles) {
    const file = path.join(dir, f);
    if (!fs.existsSync(file)) throw new Error(`${file} is missing: build the runtime with native/wasm/build.sh first`);
    hash.update(fs.readFileSync(file));
  }
  const folder = `wasm/${hash.digest('hex').slice(0, 12)}/`;
  return {
    name: 'irodori-wasm',
    config: () => ({ define: { __WASM_DIR__: JSON.stringify(folder) } }),
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const m = /\/wasm\/[0-9a-f]+\/(irodori-(?:mt|st)\.(?:js|wasm))(?:\?.*)?$/.exec(req.url ?? '');
        if (!m) return next();
        res.setHeader('Content-Type', m[1].endsWith('.wasm') ? 'application/wasm' : 'text/javascript');
        res.setHeader('Cache-Control', 'no-cache');
        for (const [k, v] of Object.entries(isolation)) res.setHeader(k, v);
        fs.createReadStream(path.join(dir, m[1])).pipe(res);
      });
    },
    generateBundle() {
      for (const f of wasmFiles) this.emitFile({ type: 'asset', fileName: folder + f, source: fs.readFileSync(path.join(dir, f)) });
    },
  };
}

/** Writes dist/sw.js from sw-template.js, with the files to precache and a version that changes with any of them. */
function serviceWorker(): Plugin {
  let outDir = '';
  return {
    name: 'irodori-sw',
    apply: 'build',
    configResolved(config) {
      outDir = config.build.outDir;
    },
    closeBundle() {
      const files: string[] = [];
      const walk = (d: string) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) walk(p);
          else files.push(path.relative(outDir, p).split(path.sep).join('/'));
        }
      };
      walk(outDir);
      files.sort();
      const version = createHash('sha256');
      for (const f of files) version.update(f).update(fs.readFileSync(path.join(outDir, f)));
      // The shell: the pages, the code, the manifests and icons. Not the runtime (cached when used), the social cards,
      // the screenshots or the source maps.
      const precache = files
        .filter((f) => !/^(wasm|og|screenshots)\/|\.map$|^(404\.html|robots\.txt|sitemap\.xml|llms(-full)?\.txt|sw\.js)$/.test(f))
        .map((f) => f.replace(/(^|\/)index\.html$/, '$1'));
      const wasmDir = files.find((f) => f.startsWith('wasm/'))?.replace(/[^/]+$/, '') ?? 'wasm/';
      const source = fs
        .readFileSync(path.join(root, 'sw-template.js'), 'utf8')
        .replace('__VERSION__', version.digest('hex').slice(0, 16))
        .replace('__BASE__', BASE)
        .replace('__WASM_DIR__', wasmDir)
        .replace('__PRECACHE__', JSON.stringify(precache));
      fs.writeFileSync(path.join(outDir, 'sw.js'), source);
    },
  };
}

export default defineConfig({
  base: BASE,
  root,
  appType: 'mpa',
  define: { __REPOSITORY__: JSON.stringify(REPOSITORY) },
  plugins: [wasm(), serviceWorker()],
  server: { headers: isolation },
  preview: { headers: isolation },
  worker: { format: 'es' },
  build: {
    target: 'es2022',
    sourcemap: true,
    modulePreload: { polyfill: false },
    assetsInlineLimit: 0,
    rollupOptions: {
      input: Object.fromEntries(
        (LANGS as { code: string; path: string }[]).map((l) => [l.code, path.join(root, l.path, 'index.html')]),
      ),
    },
  },
});
