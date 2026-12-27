import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    license: { fileName: 'third-party-licenses.txt' },
    rolldownOptions: {
      output: { postBanner: '/* Bundled dependency licenses are available at /third-party-licenses.txt. */' },
    },
  },
  server: {
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8771',
        ws: true,
      },
      '/hooks': {
        target: 'http://127.0.0.1:8771',
      },
    },
  },
});
