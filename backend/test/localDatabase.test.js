import { describe, expect, it } from 'vitest'
import { assertLocalDatabaseUrl, localDatabaseUrl } from './setup/localDatabase.js'

describe('the guard on the database the tests may use', () => {
  it('accepts a database on this machine', () => {
    for (const host of ['localhost', 'LOCALHOST', '127.0.0.1:55432', '[::1]:5432']) {
      const url = `postgres://u:p@${host}/postgres`
      expect(assertLocalDatabaseUrl(url)).toBe(url)
    }
  })

  it.each([
    'postgres://u:secret@db.example.com/live',
    'postgres://u:secret@10.0.0.5:5432/live',
    'postgres://u:secret@localhost.example.com/live',
    'postgres://localhost:secret@db.example.com/live',
    'postgres://u:secret@127.0.0.1@db.example.com/live',
    'postgres://u:secret@localhost/live?host=db.example.com',
    'postgres://u:secret@localhost/live?HOST=db.example.com',
    'postgres:///live',
    'mysql://u:secret@localhost/live',
    'localhost',
  ])('refuses %s without repeating the password', (url) => {
    let error
    try { assertLocalDatabaseUrl(url) } catch (err) { error = err }
    expect(error).toBeInstanceOf(Error)
    expect(error.message).toMatch(/TEST_DATABASE_URL/)
    expect(error.message).not.toMatch(/secret/)
  })

  it('leaves a setting that is not set alone', () => {
    expect(localDatabaseUrl('X', {})).toBeUndefined()
    expect(() => localDatabaseUrl('X', { X: 'postgres://u@remote/db' })).toThrow(/^X must point at this machine/)
  })
})
