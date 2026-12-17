import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { workshop } from './server/workshop.ts'

export default defineConfig({
  plugins: [react(), workshop()],
  base: './',
  build: {
    chunkSizeWarningLimit: 800,
    rolldownOptions: {
      input: { index: 'index.html', guide: 'guide.html' },
      output: {
        codeSplitting: { groups: [{ name: 'three', test: /node_modules[\\/]three[\\/]build/ }] },
      },
    },
  },
})
