import { worker } from '@electric-sql/pglite/worker'
import { makeDb } from './makeDb'

worker({
  async init(options: any) {
    return makeDb(options.meta)
  },
})
