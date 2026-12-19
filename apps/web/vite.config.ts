import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  return {
    plugins: [react(), tailwindcss()],
    server: { proxy: { '/api': { target: env.VITE_HARNESS_URL || 'http://localhost:3000', changeOrigin: true } } },
    build: { rollupOptions: { output: { manualChunks(id) {
      if (id.includes('/node_modules/@uiw/react-codemirror/')) return 'codemirror-react';
      if (id.includes('/node_modules/@codemirror/')) return 'codemirror-core';
      if (id.includes('/node_modules/@lezer/')) return 'codemirror-lezer';
      return undefined;
    } } } },
  };
});
