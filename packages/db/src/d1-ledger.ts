/// <reference types="node" />
import { AsyncLocalStorage } from "node:async_hooks";
import type { D1Result } from "@cloudflare/workers-types";
import { createLogger } from "@tedix/worker-kit/logger";
import { d1SqlShape } from "./d1-sql-shape";

const requestLogger = createLogger<{
	label: string;
	statements: number;
	d1WallMs: number;
	rowsRead: number;
	rowsWritten: number;
	rowsReturned: number;
	maxInFlight: number;
	overloaded: number;
	servedByReplica: number;
	servedKnown: number;
	servedRegions: string;
	topShapes: string;
	topReadShapes: string;
}>({ component: "db.request" });

type D1Analytics = {
	sink?: {
		writeDataPoint(point: {
			indexes: string[];
			blobs: string[];
			doubles: number[];
		}): void;
	};
	worker: string;
	organizationId?: string;
};

type Ledger = {
	analytics?: D1Analytics;
	limiter?: { active: number; limit: number; waiting: Array<() => void> };
	reads?: Map<string, Map<object, Promise<unknown>>>;
	label: string;
	statements: number;
	d1WallMs: number;
	rowsRead: number;
	rowsWritten: number;
	rowsReturned: number;
	inFlight: number;
	maxInFlight: number;
	overloaded: number;
	/** Statements a read replica answered: `meta.served_by_primary`, or a raw() probe. */
	servedByReplica: number;
	/** Statements whose answering instance is known; the share's denominator. */
	servedKnown: number;
	/** Regions that answered, from `meta.served_by_region`. */
	servedRegions: Set<string>;
	shapes: Map<
		string,
		{ n: number; wallMs: number; rowsReturned: number; rowsRead: number }
	>;
};
const ledgers = new AsyncLocalStorage<Ledger>();

/**
 * One summary line per scheduled or queue invocation that used D1 heavily.
 * oRPC calls already report their D1 counters in `tedix.api.procedure`; jobs
 * had no equivalent. Workers Logs adds the trigger and requestId, so overload
 * bursts can be traced to the job. Rows returned are not rows scanned.
 */
export async function withD1Ledger<T>(
	label: string,
	run: () => Promise<T>,
	options: {
		maxInFlight?: number;
		alwaysLog?: boolean;
		analytics?: D1Analytics;
	} = {},
): Promise<T> {
	if (
		options.maxInFlight !== undefined &&
		(!Number.isInteger(options.maxInFlight) || options.maxInFlight < 1)
	)
		throw new Error("D1 concurrency must be a positive integer");
	const ledger: Ledger = {
		// Nested job ledgers keep the ingress sink without importing Worker env.
		analytics: options.analytics ?? ledgers.getStore()?.analytics,
		label,
		limiter:
			options.maxInFlight === undefined
				? undefined
				: { active: 0, limit: options.maxInFlight, waiting: [] },
		statements: 0,
		d1WallMs: 0,
		rowsRead: 0,
		rowsWritten: 0,
		rowsReturned: 0,
		inFlight: 0,
		maxInFlight: 0,
		overloaded: 0,
		servedByReplica: 0,
		servedKnown: 0,
		servedRegions: new Set(),
		shapes: new Map(),
		reads: new Map(),
	};
	let failed = false;
	try {
		return await ledgers.run(ledger, run);
	} catch (error) {
		failed = true;
		throw error;
	} finally {
		// Detached work must not retain or refill an invocation's memo.
		ledger.reads?.clear();
		ledger.reads = undefined;
		if (ledger.analytics?.sink) {
			try {
				const normalized = normalizeLabel(label);
				// Slice by code point so a UTF-8 index never ends in a partial character.
				let index = "";
				let bytes = 0;
				const encoder = new TextEncoder();
				for (const character of normalized) {
					const size = encoder.encode(character).length;
					if (bytes + size > 96) break;
					index += character;
					bytes += size;
				}
				ledger.analytics.sink.writeDataPoint({
					indexes: [index],
					blobs: [
						normalized,
						ledger.analytics.worker,
						ledger.overloaded > 0 ? "refused" : failed ? "error" : "ok",
						ledger.analytics.organizationId ?? "",
					],
					doubles: [
						ledger.statements,
						ledger.d1WallMs,
						ledger.rowsRead,
						ledger.rowsWritten,
						ledger.maxInFlight,
						ledger.servedByReplica,
						ledger.servedKnown,
					],
				});
			} catch {
				// Telemetry failure must not replace a response or the original error.
			}
		}
		if (
			options.alwaysLog ||
			ledger.statements >= 25 ||
			ledger.d1WallMs >= 500 ||
			ledger.rowsRead >= 5_000 ||
			ledger.rowsReturned >= 2_000 ||
			ledger.overloaded > 0
		)
			requestLogger.info("D1 use by one request", {
				event: "db.request",
				label,
				statements: ledger.statements,
				d1WallMs: Math.round(ledger.d1WallMs),
				rowsRead: ledger.rowsRead,
				rowsWritten: ledger.rowsWritten,
				rowsReturned: ledger.rowsReturned,
				maxInFlight: ledger.maxInFlight,
				overloaded: ledger.overloaded,
				servedByReplica: ledger.servedByReplica,
				servedKnown: ledger.servedKnown,
				servedRegions: [...ledger.servedRegions].join(","),
				topReadShapes: [...ledger.shapes]
					.sort((a, b) => b[1].rowsRead - a[1].rowsRead)
					.slice(0, 3)
					.map(
						([shape, s]) =>
							`${s.n}x ${s.rowsRead}read ${s.rowsReturned}returned ${shape}`,
					)
					.join(" | "),
				topShapes: [...ledger.shapes]
					.sort((a, b) => b[1].wallMs - a[1].wallMs)
					.slice(0, 3)
					.map(
						([shape, s]) =>
							`${s.n}x ${Math.round(s.wallMs)}ms ${s.rowsReturned}rows ${shape}`,
					)
					.join(" | "),
			});
	}
}

function normalizeLabel(label: string): string {
	return label.replace(
		/\/(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,}|\d+)(?=\/|$)/gi,
		"/:id",
	);
}

/** The enclosing request, scheduled run or queue batch, with path IDs as `:id`. */
export function d1InvocationLabel(): string | undefined {
	const label = ledgers.getStore()?.label;
	return label === undefined ? undefined : normalizeLabel(label);
}

/** Use only an organization already resolved by the ingress; never look one up. */
export function setD1LedgerOrganization(organizationId: string): void {
	const analytics = ledgers.getStore()?.analytics;
	if (analytics) analytics.organizationId = organizationId;
}

export function getD1InvocationReads(): Ledger["reads"] {
	return ledgers.getStore()?.reads;
}

/** One permit covers a native call, including a sequential D1 batch. */
export async function acquireD1(): Promise<(() => void) | undefined> {
	const limiter = ledgers.getStore()?.limiter;
	if (!limiter) return;
	if (limiter.active >= limiter.limit)
		await new Promise<void>((resolve) => limiter.waiting.push(resolve));
	else limiter.active += 1;
	return () => {
		const next = limiter.waiting.shift();
		if (next) next();
		else limiter.active -= 1;
	};
}

export function beginD1Statement(): Ledger | undefined {
	const ledger = ledgers.getStore();
	if (ledger) {
		ledger.inFlight += 1;
		ledger.maxInFlight = Math.max(ledger.maxInFlight, ledger.inFlight);
	}
	return ledger;
}

export type D1ServingInstance = {
	served_by_primary?: boolean;
	served_by_region?: string;
};

export function tallyD1Statement(
	ledger: Ledger | undefined,
	sql: string,
	wallMs: number,
	result: D1Result | undefined,
	returned: number,
	error: unknown,
	served = result?.meta as D1ServingInstance | undefined,
): void {
	if (!ledger) return;
	ledger.inFlight -= 1;
	ledger.statements += 1;
	ledger.d1WallMs += wallMs;
	ledger.rowsRead += result?.meta?.rows_read ?? 0;
	ledger.rowsWritten += result?.meta?.rows_written ?? 0;
	ledger.rowsReturned += returned;
	if (typeof served?.served_by_primary === "boolean") ledger.servedKnown += 1;
	if (served?.served_by_primary === false) ledger.servedByReplica += 1;
	if (served?.served_by_region)
		ledger.servedRegions.add(served.served_by_region);
	if (error instanceof Error && /overloaded/i.test(error.message))
		ledger.overloaded += 1;
	const key = d1SqlShape(sql).slice(0, 160);
	const entry = ledger.shapes.get(key) ?? {
		n: 0,
		wallMs: 0,
		rowsReturned: 0,
		rowsRead: 0,
	};
	entry.n += 1;
	entry.wallMs += wallMs;
	entry.rowsReturned += returned;
	entry.rowsRead += result?.meta?.rows_read ?? 0;
	ledger.shapes.set(key, entry);
}
