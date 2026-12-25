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
import type { RuntimeLegacyShapes } from "./request-admin-legacy-shapes";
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
			migration: z
				.strictObject({
					older: z.int().positive(),
					entries: z.int().nonnegative(),
				})
				.optional(),
		})
		.optional(),
	storedIds: z.array(z.string().min(1)).max(10_000),
	/** Current object names of tedis that are not retired. */
	live: z.array(z.string().min(1)).max(5_000),
	/**
	 * Live names the caller proved were never used, so may have no store yet.
	 * Every other live name without a store stops an inspection or migration.
	 */
	neverUsed: z.array(z.string().min(1)).max(5_000).default([]),
	/** Current object names of retired tedis. */
	retired: z.array(z.string().min(1)).max(5_000),
	/** Names a tedi used before a rebind, rename or purge. */
	former: z.array(z.string().min(1)).max(20_000),
	/** The tedi each live name belongs to, to compare with the stored owner. */
	owners: z
		.record(z.string(), z.object({ tediId: z.string(), orgId: z.string() }))
		.optional(),
});

export interface SessionStoreState {
	shapes?: RuntimeLegacyShapes;
	state: "no_table" | "current" | "predates_chain";
	entries: number;
	/** The identity saved in the object, or null when it has none yet. */
	owner: { tediId: string; orgId: string } | null;
}

function readStoredOwner(sql: SqlStorage): SessionStoreState["owner"] {
	const table = sql.exec(
		"SELECT 1 FROM sqlite_master WHERE type='table' AND name='cf_agents_state'",
	);
	if (table.toArray().length === 0) return null;
	const [row] = sql
		.exec<{ tediId: string | null; orgId: string | null }>(
			"SELECT json_extract(state, '$.tediId') AS tediId, json_extract(state, '$.orgId') AS orgId FROM cf_agents_state WHERE id = 'cf_state_row_id'",
		)
		.toArray();
	return row?.tediId ? { tediId: row.tediId, orgId: row.orgId ?? "" } : null;
}

export function readSessionStore(
	storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
): SessionStoreState {
	const owner = readStoredOwner(storage.sql);
	const exists =
		storage.sql
			.exec(
				"SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_entries'",
			)
			.toArray().length > 0;
	if (!exists) return { state: "no_table", entries: 0, owner };
	return {
		owner,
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
		const found = new Set(stored);
		return { stored, withoutStore: unique.filter((name) => !found.has(name)) };
	};
	const live = take(input.live);
	const retired = take(input.retired);
	const former = take(input.former);
	const neverUsed = new Set(input.neverUsed);
	const unusedNames = live.withoutStore.filter((name) => neverUsed.has(name));
	return {
		unusedNames,
		liveNames: live.stored,
		retiredNames: retired.stored,
		unmatchedIds: [...left],
		counts: {
			storedObjects,
			liveStores: live.stored.length,
			retiredStores: retired.stored.length,
			formerNameStores: former.stored.length,
			unmatchedStores: left.size,
			liveTedisWithoutStore: live.withoutStore.length,
			liveTedisNeverUsedWithoutStore: unusedNames.length,
			retiredTedisWithoutStore: retired.withoutStore.length,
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
	const { liveNames, unusedNames, retiredNames, unmatchedIds, counts } =
		attributeStoredObjects(input.data, (name) =>
			durableObjectIdFromName(env.TEDI_AGENT, env, name).toString(),
		);
	const expected = input.data.inspection;
	if (
		expected &&
		(expected.retired !== retiredNames.length ||
			expected.unmatched !== unmatchedIds.length ||
			counts.liveTedisWithoutStore !== counts.liveTedisNeverUsedWithoutStore)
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
		liveOwnerMatches: 0,
		liveOwnerMissing: 0,
		liveOwnerOtherTedi: 0,
		liveOwnerOtherOrganization: 0,
		liveShapesInspected: 0,
		guestRemindersWithoutOwner: 0,
		subAgentRowsNotPathV2: 0,
		outboxEntriesWithoutClass: 0,
		pendingDailyEntries: 0,
		legacyPendingPush: 0,
		runtimeAdmissionPredatesChain: 0,
	};
	type Target = { name: string } | { id: string };
	const older: { target: Target; entries: number }[] = [];
	// A store saved under another name disproves that its tedi was never used.
	const unusedIds = new Set(
		unusedNames.map((name) => input.data.owners?.[name]?.tediId ?? name),
	);
	let unusedOwnStore = false;
	const stubFor = (target: Target) =>
		"name" in target
			? durableObjectStubByName(env.TEDI_AGENT, env, target.name)
			: durableObjectNamespace(env.TEDI_AGENT, env).get(
					durableObjectIdFromString(env.TEDI_AGENT, env, target.id),
				);
	const read = async (target: Target): Promise<SessionStoreState | null> => {
		const stub = stubFor(target);
		using _stub = releaseOnExit(stub);
		try {
			return await Promise.race([
				stub.readSessionStore(!expected),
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
		for (const { target, store } of await Promise.all(
			targets
				.slice(at, at + OPEN_CONCURRENCY)
				.map(async (target) => ({ target, store: await read(target) })),
		)) {
			if (!store) {
				live.liveUnavailable++;
				continue;
			}
			live.liveSessionEntries += store.entries;
			if (!expected && store.shapes) {
				live.liveShapesInspected++;
				live.guestRemindersWithoutOwner +=
					store.shapes.guestRemindersWithoutOwner;
				live.subAgentRowsNotPathV2 += store.shapes.subAgentRowsNotPathV2;
				live.outboxEntriesWithoutClass +=
					store.shapes.outboxEntriesWithoutClass;
				live.pendingDailyEntries += store.shapes.pendingDailyEntries;
				live.legacyPendingPush += store.shapes.legacyPendingPush;
				live.runtimeAdmissionPredatesChain +=
					store.shapes.runtimeAdmissionPredatesChain;
			}
			if (store.owner && unusedIds.has(store.owner.tediId))
				unusedOwnStore = true;
			const expectedOwner =
				"name" in target ? input.data.owners?.[target.name] : undefined;
			if (!store.owner) live.liveOwnerMissing++;
			else if (store.owner.tediId !== expectedOwner?.tediId)
				live.liveOwnerOtherTedi++;
			else if (store.owner.orgId !== expectedOwner.orgId)
				live.liveOwnerOtherOrganization++;
			else live.liveOwnerMatches++;
			if (store.state === "no_table") live.liveWithoutSessionTable++;
			else if (store.state === "current") live.liveCurrent++;
			else {
				live.livePredatingChain++;
				older.push({ target, entries: store.entries });
			}
		}
	if (expected && unusedOwnStore)
		return Response.json(
			{ ok: false, error: "A live agent's store has another name" },
			{ status: 409 },
		);
	const migration = expected?.migration;
	const entriesBefore = live.liveSessionEntries;
	let upgraded = 0;
	if (migration) {
		if (
			counts.formerNameStores !== 0 ||
			live.liveUnavailable ||
			older.length !== migration.older ||
			live.liveSessionEntries !== migration.entries
		)
			return Response.json(
				{ ok: false, error: "Session inventory changed" },
				{ status: 409 },
			);
		for (const { target, entries } of older) {
			const stub = stubFor(target);
			using _stub = releaseOnExit(stub);
			const result = await stub.upgradeSessionStore();
			if (
				result.state !== "upgraded" ||
				result.entriesBefore !== entries ||
				result.entriesAfter !== entries
			)
				break;
			upgraded++;
		}
		live.liveCurrent =
			live.liveWithoutSessionTable =
			live.livePredatingChain =
			live.liveSessionEntries =
				0;
		for (const store of await Promise.all(targets.map(read))) {
			if (!store) {
				live.liveUnavailable++;
				continue;
			}
			live.liveSessionEntries += store.entries;
			if (store.state === "current") live.liveCurrent++;
			else if (store.state === "no_table") live.liveWithoutSessionTable++;
			else live.livePredatingChain++;
		}
	}
	if (expected)
		return Response.json({
			ok: true,
			counts: {
				retiredStores: counts.retiredStores,
				unmatchedStores: counts.unmatchedStores,
				withoutSessionTable: live.liveWithoutSessionTable,
				current: live.liveCurrent,
				...(migration ? { upgraded, entriesBefore } : {}),
				predatingChain: live.livePredatingChain,
				unavailable: live.liveUnavailable,
				sessionEntries: live.liveSessionEntries,
			},
		});
	return Response.json({ ok: true, counts: { ...counts, ...live } });
}
