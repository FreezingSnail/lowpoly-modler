/// <reference types="vitest/config" />
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [react()],
  // Keep the committed GLB and painted project fixtures available to `?inline`
  // imports in tests.
  assetsInclude: ['**/*.glb', '**/*.lowpoly'],
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'scripts/**/*.test.mjs'],
  },
})
