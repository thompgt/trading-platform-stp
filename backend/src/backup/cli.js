/**
 * `npm run backup -- [--container name] [--dir path] [--keep 14]`
 * `npm run restore -- <file> --to <new database> [--container name]`
 */
import 'dotenv/config'
import { parseArgs } from 'node:util'
import { createBackup, restoreBackup } from './backup.js'

try {
  const { values, positionals: [command, file, ...extra] } = parseArgs({
    allowPositionals: true,
    options: { container: { type: 'string' }, dir: { type: 'string' }, keep: { type: 'string' }, to: { type: 'string' } },
  })
  const url = process.env.DATABASE_URL
  const container = values.container ?? (process.env.BACKUP_CONTAINER || undefined)
  if (!url) throw new Error('DATABASE_URL is not set: it says which database to back up')

  if (command === 'backup' && !file) {
    const result = await createBackup({
      url, container, dir: values.dir ?? (process.env.BACKUP_DIR || './data/backups'), keep: Number(values.keep ?? 14),
    })
    console.log(`Backed up and test-restored ${result.rows} rows in ${result.tables} tables: ${result.file}`)
    for (const name of result.deleted) console.log(`Deleted old backup ${name}`)
  } else if (command === 'restore' && file && values.to && extra.length === 0) {
    const result = await restoreBackup({ url, container, file, to: values.to })
    console.log(`Restored the backup of ${result.createdAt} into the new database ${result.database}: all ${result.tables} tables match.`)
    console.log('Nothing uses it yet. To switch, put its name at the end of DATABASE_URL and restart the backend.')
  } else {
    throw new Error('Usage: npm run backup -- [--container name] [--dir path] [--keep 14]\n'
      + '       npm run restore -- <file> --to <new database> [--container name]')
  }
} catch (err) {
  console.error(err.message)
  process.exitCode = 1
}
