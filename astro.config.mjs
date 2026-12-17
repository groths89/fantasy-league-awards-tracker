// @ts-check
import { defineConfig } from 'astro/config';
import node from '@astrojs/node';
import cloudflare from '@astrojs/cloudflare';
import tailwindcss from '@tailwindcss/vite';

// `astro dev`, tests and scripts run on Node with a local SQLite file.
// DEPLOY_TARGET=cloudflare builds the production Worker (see src/worker.ts and cloudflare.config.ts).
const cloudflareBuild = process.env.DEPLOY_TARGET === 'cloudflare';

export default defineConfig({
  output: 'server',
  adapter: cloudflareBuild ? cloudflare({ imageService: 'passthrough' }) : node({ mode: 'standalone' }),
  // the app keeps its own sessions in SQLite; Astro sessions (and a KV namespace) aren't needed
  session: false,
  vite: {
    plugins: [tailwindcss()],
    // lets the cloudflared quick tunnel reach the dev server
    server: { allowedHosts: ['.trycloudflare.com'] },
  },
});
