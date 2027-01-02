import { configDefaults, defineConfig } from 'vitest/config'
import { NEEDS_A_SERVER } from './vitest.db.config.js'

/** Unit tests: what `npm test` and CI run. None needs a server, whatever the environment says. */
export default defineConfig({
  test: {
    // Refuses any connection that leaves this machine; see the file for why.
    setupFiles: ['./test/setup/noExternalNetwork.js'],
    exclude: [...configDefaults.exclude, ...NEEDS_A_SERVER],
  },
})
