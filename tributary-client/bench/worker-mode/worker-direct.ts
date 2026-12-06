import { serveDirect } from './directWorkerHost'
import { makeDb } from './makeDb'

serveDirect((options) => makeDb(options))
