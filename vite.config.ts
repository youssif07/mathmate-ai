import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';

// The build id is printed in the site's footer so anyone can say which build they are looking at.
// It pairs the service-worker version (bumped on every deploy) with the commit that built it, so a
// stale page or an old worker is visible instead of guessed at.
const swVersion =
  (/const VERSION = '([^']+)'/.exec(readFileSync('public/sw.js', 'utf8')) || [])[1] || 'dev';
const commit = (process.env.GITHUB_SHA || 'local').slice(0, 7);
const buildId = `${swVersion}+${commit}`;

// Set base to '/mathmate-ai/' for GitHub Pages project deployment
export default defineConfig({
  plugins: [react()],
  base: '/mathmate-ai/',
  define: { __MM_BUILD__: JSON.stringify(buildId) },
});
