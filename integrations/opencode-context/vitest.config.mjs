import { defineConfig } from 'vite'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['integrations/opencode-context/**/*.test.mjs'],
  },
})
