import { buildTediConversationId } from "@tedix/api-contract/utils/runtime-identity";
import { TediSessionRepo } from "@tedix/tedi-session/session-repo";
import { readDurableLedgerState } from "./ledger-reader";
import type { State } from "./runtime-state";

/** Local, append-only turn history backed by the canonical ledger for durable reads. */
export function createTurnSessionRepo(
	storage: DurableObjectStorage,
	env: Cloudflare.Env,
	identity: () => Pick<State, "tediId" | "slug">,
): TediSessionRepo {
	return new TediSessionRepo({
		storage,
		readDurable: (sessionKey, limit) => {
			const { tediId, slug } = identity();
			if (!tediId) return Promise.resolve({ entries: [], compaction: null });
			return readDurableLedgerState({
				env,
				tediId,
				conversationId: buildTediConversationId({
					tediRef: slug || tediId,
					sessionKey,
				}),
				sessionKey,
				limit: limit ?? 50,
			});
		},
	});
}
