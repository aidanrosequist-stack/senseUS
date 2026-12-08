// Core loop for backfill-voter-keys, kept free of Deno/Supabase imports
// so it can be tested with plain Node (supabase/tests/backfill-voter-keys.test.mjs).

export type Status = Record<string, number>

export interface BackfillDeps {
  status(): Promise<Status>
  pending(limit: number): Promise<string[]>
  lookup(userIds: string[]): Promise<Record<string, string>>
  apply(keys: Record<string, string>, dryRun: boolean): Promise<Record<string, unknown>>
}

export const BATCH = 500
export const MAX_BATCHES = 200 // 100,000 voters per run; run again to continue

export async function runBackfill(deps: BackfillDeps, dryRun: boolean) {
  const before = await deps.status()
  const batches: Record<string, unknown>[] = []

  for (let i = 0; i < (dryRun ? 1 : MAX_BATCHES); i++) {
    const ids = await deps.pending(BATCH)
    if (ids.length === 0) break

    const keys = await deps.lookup(ids)
    const missing = ids.filter((id) => !/^[0-9a-f]{64}$/.test(keys[id.toLowerCase()] ?? ""))
    if (missing.length > 0) {
      throw new Error(`Key project returned no valid voter_key for ${missing.length} of ${ids.length} login IDs; nothing in this batch was written.`)
    }
    const batch: Record<string, string> = {}
    for (const id of ids) batch[id.toLowerCase()] = keys[id.toLowerCase()]

    batches.push(await deps.apply(batch, dryRun))

    // A real (non-dry) batch must clear every id it was given, or the
    // loop would fetch the same ids forever.
    if (!dryRun) {
      const again = await deps.pending(BATCH)
      if (again.some((id) => id in batch)) {
        throw new Error("A batch was written but some of its login IDs still show as missing a key; stopping.")
      }
    }
  }

  const after = dryRun ? before : await deps.status()
  const done = after.votes_missing_key === 0 && after.vote_changes_missing_key === 0
  return { dry_run: dryRun, done, before, after, batches }
}
