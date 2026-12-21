import { defineConfig } from 'electron-vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  main: {
    build: {
      // The index worker (design §3.8) and the production guard (§3.3) each run in their own utilityProcess.
      rollupOptions: { input: { index: 'src/main/index.ts', indexWorker: 'src/main/indexWorker.ts', guardWorker: 'src/main/guardWorker.ts' } },
    },
  },
  preload: {},
  renderer: { plugins: [react()] },
});
