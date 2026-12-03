/**
 * Close the databases a test created once it finishes. Databases created in
 * beforeAll (before the first mark) are left alone.
 */
import { beforeEach, afterEach } from 'vitest'
import { testDbMark, closeTestDbs } from '../src/testUtils'

let mark = 0

beforeEach(() => {
  mark = testDbMark()
})

afterEach(async () => {
  await closeTestDbs(mark)
})
