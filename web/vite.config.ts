import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const base = process.env.VITE_BASE_PATH || '/';
const outDir = process.env.VITE_OUT_DIR || 'dist';

export default defineConfig({
  base,
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:3777',
    },
  },
  build: {
    outDir,
    emptyOutDir: true,
  },
});
