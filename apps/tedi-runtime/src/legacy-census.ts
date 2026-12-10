/**
 * Read-only census of the state that only legacy tedi-runtime code still reads.
 *
 * Operators use it to decide whether the Think-era import, schedule cleanup and
 * pre-cutover hydration paths can be removed. Every read is a synchronous
 * SELECT or KV get on the object's own storage. It never runs `onStart`,
 * maintenance `ensure()`, the legacy history import, schedule reconciliation
 * or a facet's start, and it returns booleans and counts only, never stored
 * text, session keys or schedule payloads.
 *
 * Callers must enter through a synchronous method: the Agents SDK starts an
 * Agent's lifecycle (and so `onStart`) before an async RPC method runs, but not
 * before a synchronous one.
 */

import { DurableObject } from "cloudflare:workers";
import { inspectMaintenanceRecords } from "./pi-parent-services";

type CensusStorage = Pick<DurableObjectStorage, "sql" | "kv">;

/** Facet classes built on PiAgent: the only ones the legacy import and hydration touch. */
export const LEGACY_CENSUS_FACET_CLASSES = [
	"ConversationFacet",
	"JudgeSessionFacet",
	"SynthesisSessionFacet",
] as const;

/** Bounds keep one object's census inside a single blockConcurrencyWhile window. */
const MAX_FACETS = 500;
const MAX_PARENT_SESSION_KEYS = 5_000;
const FACET_READ_TIMEOUT_MS = 5_000;

/** Marker PiAgent.performLegacyImport writes after importing Think history. */
const LEGACY_IMPORT_MARKER = "pi:legacy-imported:v1";
/** Callback Think registered for declared tasks; nothing handles it any more. */
const DECLARED_TASK_CALLBACK = "_runDeclaredScheduledTask";

export const LEGACY_CENSUS_PREDICATES = [
	/** (1) A Pi facet lacks the import marker while legacy Think history rows exist. */
	"unimportedLegacyHistory",
	/** (2) The parent still holds rows in Think's cf_think_scheduled_tasks table. */
	"thinkScheduledTasks",
	/** (3) A tedix:pi:maintenance:v1:* record still has legacyCancelled=false. */
	"maintenanceLegacyUncancelled",
	/** (4) A _runDeclaredScheduledTask schedule row is still stored. */
	"declaredScheduleRows",
	/**
	 * (5) Parent harness history exists for a session key that no Pi facet has
	 * completed a turn for, so the first-facet-turn hydration path would read it.
	 * An upper bound: the D1 half of that history is not read here.
	 */
	"preCutoverFacetHistory",
	/** (6) A pre-0.35 facet wake still needs the Agents patch migration. */
	"legacyFacetWakeRows",
] as const;
export type LegacyCensusPredicate = (typeof LEGACY_CENSUS_PREDICATES)[number];

export interface LegacyFacetCensus {
	/** "census" for the storage-only reader below, "runtime" for a live PiAgent. */
	reader: "census" | "runtime";
	/** False when the facet's storage could not be read; the rest is then unset. */
	readable: boolean;
	unimportedLegacyHistory: boolean;
	/** Kept inside the runtime to match parent history; never leaves the object. */
	sessionKey: string | null;
	turnCount: number;
}

export interface LegacyObjectCensus {
	receiver: "agent" | "inert";
	/** True when the object was already running before the census reached it. */
	lifecycleStarted: boolean;
	legacyFacetWakeRowCount: number | null;
	predicates: Partial<Record<LegacyCensusPredicate, boolean>>;
	/** Predicates whose storage could not be read; absent from `predicates`. */
	unreadable: LegacyCensusPredicate[];
	facetsInspected: number;
	facetsUnreadable: number;
}

function tableNames(storage: CensusStorage): Set<string> {
	return new Set(
		storage.sql
			.exec<{ name: string }>(
				"SELECT name FROM sqlite_master WHERE type='table'",
			)
			.toArray()
			.map((row) => row.name),
	);
}

function hasRow(
	storage: CensusStorage,
	tables: Set<string>,
	table: string,
	where = "",
	...bindings: SqlStorageValue[]
): boolean {
	if (!tables.has(table)) return false;
	return (
		storage.sql
			.exec(`SELECT 1 FROM ${table} ${where} LIMIT 1`, ...bindings)
			.toArray().length > 0
	);
}

/**
 * Facet-local predicates: import marker, legacy Sessions rows and turn count.
 * Never throws: the parent decides whether to abort a facet from `reader`.
 */
export function readFacetLegacyCensus(
	storage: CensusStorage,
	reader: LegacyFacetCensus["reader"],
): LegacyFacetCensus {
	try {
		return readFacetStorage(storage, reader);
	} catch {
		return {
			reader,
			readable: false,
			unimportedLegacyHistory: false,
			sessionKey: null,
			turnCount: 0,
		};
	}
}

function readFacetStorage(
	storage: CensusStorage,
	reader: LegacyFacetCensus["reader"],
): LegacyFacetCensus {
	const tables = tableNames(storage);
	// Think used the unnamed Sessions instance (cf_agents_session_messages);
	// objects not yet lifted still hold its older assistant_messages table.
	const legacyRows =
		hasRow(storage, tables, "cf_agents_session_messages") ||
		hasRow(storage, tables, "assistant_messages");
	let sessionKey: string | null = null;
	let turnCount = 0;
	if (tables.has("cf_agents_state")) {
		const row = storage.sql
			.exec<{ state: string }>(
				"SELECT state FROM cf_agents_state WHERE id='cf_state_row_id'",
			)
			.toArray()[0];
		if (row) {
			const state = JSON.parse(row.state) as Record<string, unknown>;
			if (typeof state.sessionKey === "string") sessionKey = state.sessionKey;
			if (typeof state.turnCount === "number") turnCount = state.turnCount;
		}
	}
	return {
		reader,
		readable: true,
		unimportedLegacyHistory:
			legacyRows && storage.kv.get(LEGACY_IMPORT_MARKER) !== true,
		sessionKey,
		turnCount,
	};
}

interface FacetRow {
	className: string;
	name: string;
}

interface ParentRead {
	legacyFacetWakeRowCount: number | null;
	predicates: Partial<Record<LegacyCensusPredicate, boolean>>;
	unreadable: LegacyCensusPredicate[];
	sessionKeys: Set<string> | null;
	facets: FacetRow[] | null;
}

function attempt<T>(read: () => T): { ok: true; value: T } | { ok: false } {
	try {
		return { ok: true, value: read() };
	} catch {
		return { ok: false };
	}
}

/** Parent-local predicates and the facet registry, all synchronous SELECTs. */
export function readParentLegacyCensus(storage: CensusStorage): ParentRead {
	const tables = tableNames(storage);
	const predicates: ParentRead["predicates"] = {};
	const unreadable: LegacyCensusPredicate[] = [];
	const record = (name: LegacyCensusPredicate, read: () => boolean) => {
		const result = attempt(read);
		if (result.ok) predicates[name] = result.value;
		else unreadable.push(name);
	};
	record("thinkScheduledTasks", () =>
		hasRow(storage, tables, "cf_think_scheduled_tasks"),
	);
	record("maintenanceLegacyUncancelled", () =>
		inspectMaintenanceRecords(storage as DurableObjectStorage).some(
			(entry) => !entry.legacyCancelled,
		),
	);
	// Agents 0.35 keeps schedules in its job queue; an object that has not woken
	// since that upgrade still holds them in cf_agents_schedules.
	record(
		"declaredScheduleRows",
		() =>
			hasRow(
				storage,
				tables,
				"cf_agents_jobs",
				"WHERE fn = ?",
				DECLARED_TASK_CALLBACK,
			) ||
			hasRow(
				storage,
				tables,
				"cf_agents_schedules",
				"WHERE callback = ?",
				DECLARED_TASK_CALLBACK,
			),
	);
	let legacyFacetWakeRowCount: number | null = null;
	record("legacyFacetWakeRows", () => {
		const prefix = "cf-agents:facet-lifecycle:";
		legacyFacetWakeRowCount = tables.has("cf_agents_jobs")
			? storage.sql
					.exec<{ count: number }>(
						"SELECT count(*) AS count FROM cf_agents_jobs WHERE capability = ? AND fn = ? AND substr(id, 1, ?) = ?",
						"dynamic-agents",
						"facet-lifecycle-alarm",
						prefix.length,
						prefix,
					)
					.one().count
			: 0;
		return legacyFacetWakeRowCount > 0;
	});
	const sessionKeys = attempt(() => {
		if (!tables.has("session_entries")) return new Set<string>();
		const rows = storage.sql
			.exec<{ session_key: string }>(
				"SELECT DISTINCT session_key FROM session_entries WHERE type = 'message' LIMIT ?",
				MAX_PARENT_SESSION_KEYS + 1,
			)
			.toArray();
		if (rows.length > MAX_PARENT_SESSION_KEYS)
			throw new Error("parent session inventory exceeds census bound");
		return new Set(rows.map((row) => row.session_key));
	});
	const facets = attempt(() => {
		if (!tables.has("cf_agents_sub_agents")) return [];
		const placeholders = LEGACY_CENSUS_FACET_CLASSES.map(() => "?").join(",");
		const rows = storage.sql
			.exec<{ class: string; name: string }>(
				`SELECT class, name FROM cf_agents_sub_agents WHERE class IN (${placeholders}) LIMIT ?`,
				...LEGACY_CENSUS_FACET_CLASSES,
				MAX_FACETS + 1,
			)
			.toArray();
		if (rows.length > MAX_FACETS)
			throw new Error("facet inventory exceeds census bound");
		return rows.map((row) => ({ className: row.class, name: row.name }));
	});
	return {
		legacyFacetWakeRowCount,
		predicates,
		unreadable,
		sessionKeys: sessionKeys.ok ? sessionKeys.value : null,
		facets: facets.ok ? facets.value : null,
	};
}

type CensusFacetStub = {
	legacyCensusFacet(): Promise<LegacyFacetCensus> | LegacyFacetCensus;
};

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	return Promise.race([
		promise,
		new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error("facet read timed out")), ms);
		}),
	]).finally(() => clearTimeout(timer));
}

/**
 * Census one parent object and its Pi facets.
 *
 * A facet that is not running is opened with {@link LegacyCensusFacet}, which
 * reads storage and nothing else, and is aborted inside blockConcurrencyWhile,
 * before the input gate opens, so no production request can receive it. A
 * running facet is a live PiAgent (or an inert receiver) and is read through
 * its own synchronous method, never aborted.
 */
export function censusLegacyObject(
	ctx: DurableObjectState,
	receiver: LegacyObjectCensus["receiver"],
	lifecycleStarted: boolean,
): Promise<LegacyObjectCensus> {
	const parent = readParentLegacyCensus(ctx.storage);
	const censusClass = (ctx.exports as unknown as Record<string, unknown>)
		.LegacyCensusFacet as DurableObjectClass | undefined;
	const facetRows = parent.facets ?? [];
	return ctx.blockConcurrencyWhile(async () => {
		const results: LegacyFacetCensus[] = [];
		let facetsUnreadable = 0;
		for (const row of facetRows) {
			const key = `${row.className}\0${row.name}`;
			let reader: LegacyFacetCensus["reader"] | undefined;
			try {
				if (!censusClass) throw new Error("census facet class is not exported");
				// Facet storage is keyed by this name; the reader never reads ctx.id.
				const stub = ctx.facets.get(key, () => ({
					class: censusClass,
				})) as unknown as CensusFacetStub;
				const result = await withTimeout(
					Promise.resolve(stub.legacyCensusFacet()),
					FACET_READ_TIMEOUT_MS,
				);
				reader = result.reader;
				if (result.readable) results.push(result);
				else facetsUnreadable += 1;
			} catch {
				facetsUnreadable += 1;
			} finally {
				// Only a reader that says it is ours is aborted. A facet that was
				// already running is a runtime facet, possibly mid-turn, and an
				// unknown failure must not risk aborting it.
				if (reader === "census")
					ctx.facets.abort(key, new Error("legacy census read finished"));
			}
		}
		const predicates = { ...parent.predicates };
		const unreadable = [...parent.unreadable];
		const facetsComplete = parent.facets !== null && facetsUnreadable === 0;
		if (results.some((facet) => facet.unimportedLegacyHistory))
			predicates.unimportedLegacyHistory = true;
		else if (facetsComplete) predicates.unimportedLegacyHistory = false;
		else unreadable.push("unimportedLegacyHistory");
		if (parent.sessionKeys !== null) {
			const facetOwned = new Set(
				results
					.filter((facet) => facet.turnCount > 0 && facet.sessionKey)
					.map((facet) => facet.sessionKey as string),
			);
			const pending = [...parent.sessionKeys].some(
				(key) => !facetOwned.has(key),
			);
			// An unmatched key may belong to a facet that could not be read.
			if (!pending) predicates.preCutoverFacetHistory = false;
			else if (facetsComplete) predicates.preCutoverFacetHistory = true;
			else unreadable.push("preCutoverFacetHistory");
		} else unreadable.push("preCutoverFacetHistory");
		return {
			receiver,
			lifecycleStarted,
			legacyFacetWakeRowCount: parent.legacyFacetWakeRowCount,
			predicates,
			unreadable,
			facetsInspected: results.length,
			facetsUnreadable,
		};
	});
}

/**
 * Storage-only facet receiver for the census. Opening a facet with this class
 * instead of its runtime class means no Agent constructor, schema migration,
 * Pi startup or legacy import runs. The census aborts it after one read.
 */
export class LegacyCensusFacet extends DurableObject<Cloudflare.Env> {
	legacyCensusFacet(): LegacyFacetCensus {
		return readFacetLegacyCensus(this.ctx.storage, "census");
	}
	override async fetch(): Promise<Response> {
		return new Response("legacy census reader", { status: 423 });
	}
}

export interface LegacyCensusPageResult {
	requested: number;
	inspected: number;
	unreadable: number;
	invalidIds: number;
	inert: number;
	lifecycleStarted: number;
	/** Objects with at least one predicate it could not read. */
	partial: number;
	counts: Record<LegacyCensusPredicate, number>;
	legacyFacetWakeRowCount: number;
	/** Objects for which any readable predicate is true. */
	union: number;
	unreadableByPredicate: Record<LegacyCensusPredicate, number>;
	facets: { inspected: number; unreadable: number };
}

function zeroCounts(): Record<LegacyCensusPredicate, number> {
	return Object.fromEntries(
		LEGACY_CENSUS_PREDICATES.map((name) => [name, 0]),
	) as Record<LegacyCensusPredicate, number>;
}

/** Fold per-object results into aggregate counts; never carries ids or payloads. */
export function aggregateLegacyCensus(
	requested: number,
	invalidIds: number,
	objects: Array<LegacyObjectCensus | null>,
): LegacyCensusPageResult {
	const page: LegacyCensusPageResult = {
		requested,
		inspected: 0,
		unreadable: 0,
		invalidIds,
		inert: 0,
		lifecycleStarted: 0,
		partial: 0,
		counts: zeroCounts(),
		legacyFacetWakeRowCount: 0,
		union: 0,
		unreadableByPredicate: zeroCounts(),
		facets: { inspected: 0, unreadable: 0 },
	};
	for (const object of objects) {
		if (!object) {
			page.unreadable += 1;
			continue;
		}
		page.inspected += 1;
		page.legacyFacetWakeRowCount += object.legacyFacetWakeRowCount ?? 0;
		if (object.receiver === "inert") page.inert += 1;
		if (object.lifecycleStarted) page.lifecycleStarted += 1;
		if (object.unreadable.length > 0) page.partial += 1;
		for (const name of object.unreadable) page.unreadableByPredicate[name] += 1;
		let any = false;
		for (const name of LEGACY_CENSUS_PREDICATES) {
			if (object.predicates[name]) {
				page.counts[name] += 1;
				any = true;
			}
		}
		if (any) page.union += 1;
		page.facets.inspected += object.facetsInspected;
		page.facets.unreadable += object.facetsUnreadable;
	}
	return page;
}
