import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';
import { serviceWorker } from './tools/service-worker.mjs';
import { TRAFFIC_VERSION } from './src/modules/traffic/version.js';

// Computes the effective V2.xxx display version so feature branches never need
// to edit src/modules/traffic/version.js or index.html (preventing PR conflicts).
// Uses the higher of the fallback in version.js and (FIRST_VERSION + commits since the first one).
const FIRST_VERSION = 697; // the number this repo's first commit counts as
function effectiveDisplayVersion() {
  const match = /^V2\.(\d+)$/.exec(TRAFFIC_VERSION);
  const fallbackNum = match ? Number(match[1]) : FIRST_VERSION;
  try {
    const count = Number(
      execSync('git rev-list --count --first-parent HEAD', { stdio: ['ignore', 'pipe', 'ignore'] })
        .toString()
        .trim(),
    );
    if (Number.isFinite(count) && count > 0) {
      const gitNum = FIRST_VERSION + count - 1;
      return `V2.${Math.max(fallbackNum, gitNum)}`;
    }
  } catch {
    // Fallback to TRAFFIC_VERSION when git history is unavailable.
  }
  return TRAFFIC_VERSION;
}

// The version sent with bug reports and shown in the footer's tooltip: build date plus commit.
function appVersion(built) {
  const date = built.slice(0, 10);
  // The checked-out commit first: in the Pages deploy, GITHUB_SHA is main's latest
  // commit, which can be newer than the one CI passed and that is being built.
  let commit;
  try {
    commit = execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    commit = process.env.GITHUB_SHA?.slice(0, 7) ?? 'local';
  }
  return `${date} ${commit}`;
}

// Writes the version and build time into index.html as <meta name="app-version">
// and <meta name="app-built">, and stamps the resolved V2.xxx display version
// into both index.html and src/modules/traffic/version.js so feature branches
// never collide on version bumps.
function versionMeta() {
  const built = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  const version = appVersion(built);
  const displayVersion = effectiveDisplayVersion();
  return {
    name: 'app-version-meta',
    transform(code, id) {
      if (id.replace(/\\/g, '/').endsWith('/src/modules/traffic/version.js')) {
        return {
          code: code.replace(
            /export const TRAFFIC_VERSION = '[^']*';/,
            `export const TRAFFIC_VERSION = '${displayVersion}';`,
          ),
          map: null,
        };
      }
      return null;
    },
    transformIndexHtml: (html) => ({
      html: html.replace(
        /<span class="version-badge">[^<]*<\/span>/,
        `<span class="version-badge">${displayVersion}</span>`,
      ),
      tags: [
        { tag: 'meta', attrs: { name: 'app-version', content: version }, injectTo: 'head' },
        { tag: 'meta', attrs: { name: 'app-built', content: built }, injectTo: 'head' },
      ],
    }),
  };
}

// Puts THIRD-PARTY.md on the site as third-party.txt (About links to it): the packages' licenses ask that their notices go with the code.
function thirdPartyNotices() {
  const read = () => readFileSync(new URL('./THIRD-PARTY.md', import.meta.url), 'utf8');
  return {
    name: 'third-party-notices',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'third-party.txt', source: read() });
    },
    configureServer(server) {
      server.middlewares.use('/third-party.txt', (_req, res) => {
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.end(read());
      });
    },
  };
}

export default defineConfig({
  base: './', // relative paths, so the site works in a subfolder too
  plugins: [versionMeta(), thirdPartyNotices(), serviceWorker()],
  optimizeDeps: { entries: ['index.html'] },
  build: {
    outDir: 'dist',
    manifest: true, // read by tools/check-size.mjs
    target: 'es2022',
    rollupOptions: { input: { main: 'index.html' } },
  },
  // The browser tests run on `vite preview`. Its CORS answer adds "Vary: Origin",
  // which GitHub Pages doesn't send; with it, the service worker's kept copy of the
  // main script never matches (that request carries an Origin header), so the
  // offline tests would test a server the app is never published on.
  preview: { cors: false },
});
