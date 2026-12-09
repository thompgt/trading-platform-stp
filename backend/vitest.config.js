import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // Refuses any connection that leaves this machine; see the file for why.
    setupFiles: ['./test/setup/noExternalNetwork.js'],
  },
})
