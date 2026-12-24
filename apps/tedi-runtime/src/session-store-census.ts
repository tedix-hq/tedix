/**
 * Census of the AgentTediDO namespace: attributes every stored
 * object to a tedi and reads the session table of live tedis by default.
 *
 * Names become ids with `idFromName`, which opens nothing. Only a separate operator grant
 * permits retired and unmatched reads. Constructing an Agent can migrate the
 * SDK's own tables. Live stores are addressed by name, because an object
 * first loaded by id has no `ctx.id.name` for later callers
 * (cloudflare/workerd#8537). Returns counts only.
 */
import {
	openSessionEntriesStore,
	sessionEntriesPredateChain,
} from "@tedix/db/session-entries-store/store";
import {
	durableObjectIdFromName,
	durableObjectIdFromString,
	durableObjectNamespace,
	durableObjectStubByName,
} from "@tedix/worker-kit/durable-objects";
import * as z from "zod";
import { releaseOnExit } from "./rpc-lifetime";
import { refuseFleetOperatorRequest } from "./session-store-upgrade";

export const SESSION_STORE_CENSUS_PATH = "/__internal/session-store/census";

const OPEN_CONCURRENCY = 20;
const OPEN_TIMEOUT_MS = 2_000;

const CensusInput = z.object({
	inspection: z
		.strictObject({
			retired: z.int().nonnegative(),
			unmatched: z.int().nonnegative(),
		})
		.optional(),
	storedIds: z.array(z.string().min(1)).max(10_000),
	/** Current object names of tedis that are not retired. */
	live: z.array(z.string().min(1)).max(5_000),
	/** Current object names of retired tedis. */
	retired: z.array(z.string().min(1)).max(5_000),
	/** Names a tedi used before a rebind, rename or purge. */
	former: z.array(z.string().min(1)).max(20_000),
});

export interface SessionStoreState {
	state: "no_table" | "current" | "predates_chain";
	entries: number;
}

export function readSessionStore(
	storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
): SessionStoreState {
	const exists =
		storage.sql
			.exec(
				"SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_entries'",
			)
			.toArray().length > 0;
	if (!exists) return { state: "no_table", entries: 0 };
	return {
		state: sessionEntriesPredateChain(openSessionEntriesStore(storage))
			? "predates_chain"
			: "current",
		entries: Number(
			storage.sql
				.exec<{ n: number }>("SELECT count(*) AS n FROM session_entries")
				.one().n,
		),
	};
}

/**
 * Puts each stored id in exactly one group. A name can have had several
 * owners (a retired tedi's slug is reused), so live wins over retired, and
 * retired over former.
 */
export function attributeStoredObjects(
	input: z.infer<typeof CensusInput>,
	idOf: (name: string) => string,
) {
	const left = new Set(input.storedIds);
	const storedObjects = left.size;
	const take = (names: string[]) => {
		const unique = [...new Set(names)];
		const stored = unique.filter((name) => left.delete(idOf(name)));
		return { stored, withoutStore: unique.length - stored.length };
	};
	const live = take(input.live);
	const retired = take(input.retired);
	const former = take(input.former);
	return {
		liveNames: live.stored,
		retiredNames: retired.stored,
		unmatchedIds: [...left],
		counts: {
			storedObjects,
			liveStores: live.stored.length,
			retiredStores: retired.stored.length,
			formerNameStores: former.stored.length,
			unmatchedStores: left.size,
			liveTedisWithoutStore: live.withoutStore,
			retiredTedisWithoutStore: retired.withoutStore,
		},
	};
}

export async function handleSessionStoreCensus(
	request: Request,
	env: Cloudflare.Env,
): Promise<Response> {
	const refused = await refuseFleetOperatorRequest(request, env);
	if (refused) return refused;
	const input = CensusInput.safeParse(await request.json().catch(() => null));
	if (!input.success)
		return Response.json(
			{ ok: false, error: "Invalid census input" },
			{ status: 400 },
		);
	const { liveNames, retiredNames, unmatchedIds, counts } =
		attributeStoredObjects(input.data, (name) =>
			durableObjectIdFromName(env.TEDI_AGENT, env, name).toString(),
		);
	const expected = input.data.inspection;
	if (
		expected &&
		(expected.retired !== retiredNames.length ||
			expected.unmatched !== unmatchedIds.length ||
			counts.liveTedisWithoutStore !== 0)
	)
		return Response.json(
			{ ok: false, error: "Inventory changed" },
			{ status: 409 },
		);
	const targets = expected
		? [
				...retiredNames.map((name) => ({ name })),
				...unmatchedIds.map((id) => ({ id })),
			]
		: liveNames.map((name) => ({ name }));
	const live = {
		liveWithoutSessionTable: 0,
		liveCurrent: 0,
		livePredatingChain: 0,
		liveUnavailable: 0,
		liveSessionEntries: 0,
	};
	const read = async (
		target: { name: string } | { id: string },
	): Promise<SessionStoreState | null> => {
		const stub =
			"name" in target
				? durableObjectStubByName(env.TEDI_AGENT, env, target.name)
				: durableObjectNamespace(env.TEDI_AGENT, env).get(
						durableObjectIdFromString(env.TEDI_AGENT, env, target.id),
					);
		using _stub = releaseOnExit(stub);
		try {
			return await Promise.race([
				stub.readSessionStore(),
				new Promise<null>((resolve) =>
					setTimeout(() => resolve(null), OPEN_TIMEOUT_MS),
				),
			]);
		} catch (error) {
			console.warn(
				JSON.stringify({
					signal: "session_store.census_read_failed",
					error: error instanceof Error ? error.name : "unknown",
				}),
			);
			return null;
		}
	};
	for (let at = 0; at < targets.length; at += OPEN_CONCURRENCY)
		for (const store of await Promise.all(
			targets.slice(at, at + OPEN_CONCURRENCY).map(read),
		)) {
			if (!store) {
				live.liveUnavailable++;
				continue;
			}
			live.liveSessionEntries += store.entries;
			if (store.state === "no_table") live.liveWithoutSessionTable++;
			else if (store.state === "current") live.liveCurrent++;
			else live.livePredatingChain++;
		}
	if (expected)
		return Response.json({
			ok: true,
			counts: {
				retiredStores: counts.retiredStores,
				unmatchedStores: counts.unmatchedStores,
				withoutSessionTable: live.liveWithoutSessionTable,
				current: live.liveCurrent,
				predatingChain: live.livePredatingChain,
				unavailable: live.liveUnavailable,
				sessionEntries: live.liveSessionEntries,
			},
		});
	return Response.json({ ok: true, counts: { ...counts, ...live } });
}
