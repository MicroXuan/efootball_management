import { configDefaults, defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { adminManualChunk } from './src/build/manual-chunks';

export default defineConfig({
  plugins: [react()],
  // Only serve the WeChat business-domain proof on the trial workspace.
  publicDir: process.env.VITE_API_BASE_URL === 'https://efm-dev-330149-5-1495246258.sh.run.tcloudbase.com'
    ? 'public-trial' : 'public',
  server: {
    port: 4173,
    proxy: { '/v1': 'http://127.0.0.1:3000' }
  },
  build: {
    rollupOptions: {
      output: { manualChunks: adminManualChunk }
    }
  },
  test: {
    // Deployment checks use node:test and run separately from the browser tests.
    exclude: [...configDefaults.exclude, 'scripts/staging-release.test.mjs'],
    globals: true,
    environment: 'jsdom',
    setupFiles: './src/test/setup.ts',
    restoreMocks: true,
    clearMocks: true
  }
});
