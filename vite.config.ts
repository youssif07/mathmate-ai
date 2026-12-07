import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Set base to '/mathmate-ai/' for GitHub Pages project deployment
export default defineConfig({
  plugins: [react()],
  base: '/mathmate-ai/',
});
