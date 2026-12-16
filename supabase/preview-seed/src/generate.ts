// Regenerate supabase/seed.sql from fixtures.ts.
//   npm run generate --workspace=tributary-preview-seed
import { writeFileSync } from 'node:fs'
import { buildAccount } from './build.js'
import { PREVIEW_ACCOUNT } from './fixtures.js'
import { renderSeedSql } from './sql.js'
import { SEED_PATH } from './paths.js'

const built = await buildAccount(PREVIEW_ACCOUNT)
const sql = renderSeedSql({ fixture: PREVIEW_ACCOUNT, authKey: built.keys.authKey, blobs: built.blobs })
writeFileSync(SEED_PATH, sql)

console.log(`Wrote ${SEED_PATH} (${(sql.length / 1024).toFixed(0)} KiB)`)
console.log(`  login: ${PREVIEW_ACCOUNT.email} / ${PREVIEW_ACCOUNT.password}`)
console.log(`  home stream: ${built.keys.homeStreamId}`)
for (const lib of built.libraries) console.log(`  library "${lib.name}": ${lib.streamId}`)
console.log(`  ${built.blobs.length} stream entries`)
