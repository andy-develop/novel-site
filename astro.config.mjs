import { defineConfig } from 'astro/config';
import cloudflare from '@astrojs/cloudflare';
import node from '@astrojs/node';
import vue from '@astrojs/vue';
// Use Node adapter for local dev/build (Node 24 incompatible with miniflare)
// Cloudflare adapter is used in CI (Node 22) via CF_PAGES=true
const isCF = process.env.CF_PAGES === '1' || process.env.CF_PAGES === 'true';

export default defineConfig({
  output: 'server',
  adapter: isCF
    ? cloudflare({
        platformProxy: { enabled: false },
      })
    : node({ mode: 'standalone' }),
  site: 'https://lyriq.top',
  integrations: [
    vue(),
  ],
  trailingSlash: 'never',
  security: {
    checkOrigin: false,
  },
  vite: {
    build: {
      rollupOptions: {
        external: ['cloudflare:workers'],
        // Same banner the Cloudflare adapter injects, set explicitly so the
        // Node adapter build (used by the bake workflow) produces identical
        // client asset hashes to the deployed Cloudflare build.
        output: { banner: 'globalThis.process ??= {}; globalThis.process.env ??= {};' },
      },
    },
  },
});
