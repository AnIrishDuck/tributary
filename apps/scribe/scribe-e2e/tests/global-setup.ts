// Starts the e2e stack for this test run and stops it afterwards.
//
// E2E_STACK=external skips both: use it after `npm run stack:up` to run the
// tests repeatedly against a stack that stays up (much faster to iterate).
import { up, down } from '../scripts/stack.mjs'

export default async function globalSetup(): Promise<(() => Promise<void>) | void> {
  if (process.env.E2E_STACK === 'external') return
  try {
    await up()
  } catch (err) {
    await down()
    throw err
  }
  return async () => {
    if (process.env.E2E_KEEP_STACK) {
      console.log('[e2e-stack] E2E_KEEP_STACK set; leaving the stack up (stop it with `npm run stack:down`)')
      return
    }
    await down()
  }
}
