import {
	listCachedSealedLogPartitions,
	seedSealedLogPartitions,
} from "@tedix/db/queries/log-partitions";

type SealedRange = Pick<
	ReturnType<typeof listCachedSealedLogPartitions>[number],
	"binding" | "row"
>;

const PREFIX = "log-partitions:sealed:v1:";
// Read each range again weekly, so a mistaken rebinding cannot linger.
const SHARED_SECONDS = 7 * 86_400;

/**
 * Waking an idle sealed partition takes 5 to 13 s, and a new isolate would do
 * it only to learn a range that sealing made final. Adopt the ranges other
 * isolates read. The returned function shares the ones this request had to
 * read itself; call it after the partition reads.
 *
 * The shared value holds only the directory row, never tenant data. A KV
 * failure falls back to reading the partition.
 */
export async function adoptSharedSealedLogPartitions(
	env: object & { IDENTITY_ROUTING_KV?: KVNamespace },
): Promise<() => Promise<void>> {
	const kv = env.IDENTITY_ROUTING_KV;
	if (!kv) return async () => {};
	if (!listCachedSealedLogPartitions(env).length) {
		const bindings = Object.keys(env).filter((name) =>
			/^LOGS_DB_\d+$/.test(name),
		);
		await Promise.all(
			bindings.map(async (binding) => {
				const saved = await kv
					.get<{ row: SealedRange["row"]; readAt: number }>(
						PREFIX + binding,
						"json",
					)
					.catch(() => null);
				if (!saved) return;
				seedSealedLogPartitions(
					env,
					[{ binding, row: saved.row }],
					saved.readAt + SHARED_SECONDS * 1_000,
				);
			}),
		);
	}
	const known = new Set(
		listCachedSealedLogPartitions(env).map(({ binding }) => binding),
	);
	return async () => {
		await Promise.all(
			listCachedSealedLogPartitions(env)
				.filter(({ binding }) => !known.has(binding))
				.map(({ binding, row }) =>
					kv
						.put(
							PREFIX + binding,
							JSON.stringify({ row, readAt: Date.now() }),
							{ expirationTtl: SHARED_SECONDS },
						)
						.catch(() => {}),
				),
		);
	};
}
