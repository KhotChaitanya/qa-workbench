import { defineConfig } from 'electron-vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  main: {
    build: {
      // The index worker runs in its own utilityProcess (design §3.8).
      rollupOptions: { input: { index: 'src/main/index.ts', indexWorker: 'src/main/indexWorker.ts' } },
    },
  },
  preload: {},
  renderer: { plugins: [react()] },
});
