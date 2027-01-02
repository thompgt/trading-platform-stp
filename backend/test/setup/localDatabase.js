/**
 * The database suites create and drop databases, so they may only ever be pointed at this machine.
 * Checked here rather than left to the person typing the URL.
 */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * Return `url` if it is a Postgres URL for this machine, and throw otherwise. The message never
 * quotes the URL, which can hold a password.
 *
 * @param {string} url
 * @param {string} [name] the setting it came from, for the message
 */
export function assertLocalDatabaseUrl(url, name = 'TEST_DATABASE_URL') {
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    throw new Error(`${name} is not a valid URL`)
  }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) throw new Error(`${name} must be a postgres:// URL`)
  if (!LOCAL_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`${name} must point at this machine (localhost or 127.0.0.1), not "${parsed.hostname}": these tests create and drop databases`)
  }
  // node-postgres lets `?host=` override the host in the URL.
  for (const key of parsed.searchParams.keys()) {
    if (['host', 'hostaddr', 'port'].includes(key.toLowerCase())) throw new Error(`${name} may not set "${key}" as a parameter: it would override the host`)
  }
  return url
}

/** The value of an environment setting if it is set, checked as above. */
export const localDatabaseUrl = (name, env = process.env) => (env[name] ? assertLocalDatabaseUrl(env[name], name) : undefined)
