import {
	listCachedSealedLogPartitions,
	seedSealedLogPartitions,
} from "@tedix/db/queries/log-partitions";

type Saved = {
	savedAt: number;
	rows: ReturnType<typeof listCachedSealedLogPartitions>;
};

const KEY = "log-partitions:sealed";
// Read each range again weekly, so a mistaken rebinding cannot linger.
const SAVED_MS = 7 * 86_400_000;

/**
 * A redeploy restarts this object, and waking an idle sealed partition stalls
 * about 10 s. Keep the ranges it read and the reply lookups each partition
 * answered empty, so Home reconciliation skips partitions that cannot hold,
 * or have already shown they do not hold, an old reply.
 */
export async function withSavedSealedLogPartitions<T>(
	env: object,
	kv: SyncKvStorage,
	run: () => Promise<T>,
): Promise<T> {
	const saved = kv.get<Saved>(KEY);
	const fresh = saved && Date.now() - saved.savedAt < SAVED_MS;
	if (fresh) seedSealedLogPartitions(env, saved.rows, saved.savedAt + SAVED_MS);
	try {
		return await run();
	} finally {
		const rows = listCachedSealedLogPartitions(env);
		// Adding a newly read range must not extend the unverified ones.
		if (
			rows.length &&
			(!fresh || JSON.stringify(rows) !== JSON.stringify(saved.rows))
		)
			kv.put(KEY, {
				savedAt: fresh ? saved.savedAt : Date.now(),
				rows,
			} satisfies Saved);
	}
}
