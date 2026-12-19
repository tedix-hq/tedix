import { deltaTable } from "./copy-delta-table.ts";
import { isD1Overloaded, quoteIdent, type CopyPorts } from "./copy-source.ts";
import { copyTable, type CopyResult } from "./copy-table.ts";
import { coreCopyPlan, CORE_COPY_SKIPPED } from "./plan.ts";

/**
 * Pages per tick when no extra lanes are opened.
 */
const CRON_PAGE_BUDGET = 60;
/**
 * Longer than a normal tick (about 3–5 minutes), so the two-minute cron
 * never starts a second tick beside a running one. A tick the runtime kills
 * never clears its lease, so it stays short enough to block only a few.
 */
const CRON_LEASE_MS = 6 * 60_000;

/**
 * Large append-only logs copied after every other table. Nothing reads them
 * to serve a request's core data, so they can finish after the switch.
 */
const DEFERRED_TABLES: ReadonlySet<string> = new Set([
	"skill_run_artifacts",
	"external_agent_attributions",
	"kernel_runtime_events",
	"tedi_runtime_events",
	"widget_events",
	"learning_interaction_events",
	"tedi_plugin_events",
	"tedi_email_events",
	"harness_eval_results",
	"harness_subject_trace_bundles",
	"trace_bundles",
	"skill_usage_events",
	"graph_retrieval_benchmark_results",
]);

/** Tables copied side by side per tick, each lane on its own connection. */
// Eight lanes ran the Worker out of memory when several large-row tables
// were in flight together.
const CRON_LANES = 4;
/**
 * Pages per lane per tick. The lanes stay under D1's 1,000 queries per
 * invocation, with room for the window and hot-start probes.
 */
const LANE_PAGE_BUDGET = 100;

export interface LanePorts {
	ports: CopyPorts;
	end(): Promise<void>;
}

/**
 * POST /reset: empties every planned Postgres table and drops all
 * checkpoints, so the copy starts again from nothing. Only while idle.
 */
export async function resetCopy(
	ports: CopyPorts,
): Promise<{ truncated: number }> {
	if ((await ports.store.runState()).mode !== "idle")
		throw new Error("Stop the run (POST /run stop) before a reset");
	const tables = coreCopyPlan().map((entry) => quoteIdent(entry.table));
	await ports.query(`TRUNCATE ${tables.join(", ")} CASCADE`, []);
	await ports.store.clearAll();
	return { truncated: tables.length };
}

export interface StatusReport {
	mode: string;
	note?: string;
	tables: {
		table: string;
		status: string;
		pages?: number;
		done?: boolean;
		lastError?: string;
	}[];
	skipped: { table: string; reason: string }[];
}

export async function copyStatus(ports: CopyPorts): Promise<StatusReport> {
	const run = await ports.store.runState();
	const tables = [];
	for (const entry of coreCopyPlan()) {
		const progress = await ports.store.tableProgress(entry.table);
		tables.push({
			table: entry.table,
			status: progress?.status ?? "pending",
			pages: progress?.pages ?? 0,
			done: progress?.state?.done ?? false,
			lastError: progress?.lastError,
		});
	}
	return {
		mode: run.mode,
		note: run.note,
		tables,
		skipped: CORE_COPY_SKIPPED,
	};
}

/**
 * One cron tick: while the run says "running", copy unfinished tables in plan
 * order until the page budget is spent. A lease keeps a slow tick and the
 * next one from writing the same table; a crashed tick's lease expires.
 * A table D1 refused stays paused and is resumed by a later tick.
 */
export async function cronTick(
	ports: CopyPorts,
	openLane?: () => LanePorts,
): Promise<CopyResult | null> {
	const { store } = ports;
	const run = await store.runState();
	if (run.mode !== "running" && run.mode !== "delta") return null;
	const lease = await store.leaseUntil();
	if (lease && Date.parse(lease) > Date.now()) return null;
	await store.setLease(new Date(Date.now() + CRON_LEASE_MS).toISOString());
	try {
		if (run.mode === "delta") {
			await deltaTick(ports, openLane);
			return null;
		}
		const queue: string[] = [];
		for (const entry of coreCopyPlan()) {
			const progress = await store.tableProgress(entry.table);
			if (
				progress?.status === "done" ||
				progress?.status === "verified" ||
				progress?.status === "error"
			)
				continue;
			queue.push(entry.table);
		}
		// Core tables first: the switch can happen once they are done, while
		// these append-only logs finish afterwards in insert-only mode.
		queue.sort(
			(a, b) => Number(DEFERRED_TABLES.has(a)) - Number(DEFERRED_TABLES.has(b)),
		);
		if (queue.length === 0) {
			await store.setRunState({
				mode: "idle",
				note: "all planned tables copied",
				updatedAt: new Date().toISOString(),
			});
			return null;
		}
		const results: CopyResult[] = [];
		// D1 refusing a read stops every lane for this tick.
		let refused = false;
		const lane = async (lanePorts: CopyPorts) => {
			let budget = openLane ? LANE_PAGE_BUDGET : CRON_PAGE_BUDGET;
			while (budget > 0 && !refused) {
				const table = queue.shift();
				if (!table) return;
				const before = (await lanePorts.store.tableProgress(table))?.pages ?? 0;
				let result: CopyResult;
				try {
					result = await copyTable(lanePorts, table, { maxPages: budget });
				} catch (error) {
					if (isD1Overloaded(error)) refused = true;
					throw error;
				}
				results.push(result);
				budget -= Math.max(1, result.pages - before);
				if (result.status === "paused") refused = true;
				// A table left unfinished resumes on the next tick.
				if (result.status !== "done" && result.status !== "error") return;
			}
		};
		const lanes: LanePorts[] = openLane
			? Array.from({ length: CRON_LANES }, () => openLane())
			: [{ ports, end: async () => undefined }];
		try {
			await Promise.allSettled(lanes.map((l) => lane(l.ports)));
		} finally {
			await Promise.allSettled(lanes.map((l) => l.end()));
		}
		return results.at(-1) ?? null;
	} finally {
		await store.setLease(undefined);
	}
}

/** Starts the final delta: every table with a finished first copy. */
export async function startDelta(
	ports: CopyPorts,
	run: { since: string; recentSince: string },
): Promise<void> {
	// Each delta run starts every table afresh: a second run (after the
	// switch) copies what D1 received since the first.
	for (const entry of coreCopyPlan())
		await ports.store.clearDeltaProgress(entry.table);
	await ports.store.setDeltaRun({
		...run,
		startedAt: new Date().toISOString(),
	});
	await ports.store.setRunState({
		mode: "delta",
		note: `delta since ${run.since}`,
		updatedAt: new Date().toISOString(),
	});
}

/** One cron tick of the delta: lanes over tables whose delta is not done. */
async function deltaTick(
	ports: CopyPorts,
	openLane?: () => LanePorts,
): Promise<void> {
	const queue: string[] = [];
	for (const entry of coreCopyPlan()) {
		const progress = await ports.store.deltaProgress(entry.table);
		if (progress && ["done", "skipped", "error"].includes(progress.status))
			continue;
		queue.push(entry.table);
	}
	if (queue.length === 0) {
		await ports.store.setRunState({
			mode: "idle",
			note: "delta done",
			updatedAt: new Date().toISOString(),
		});
		return;
	}
	const lanes: LanePorts[] = openLane
		? Array.from({ length: CRON_LANES }, () => openLane())
		: [{ ports, end: async () => undefined }];
	const lane = async (lanePorts: CopyPorts) => {
		for (let table = queue.shift(); table; table = queue.shift()) {
			const progress = await deltaTable(lanePorts, table, {
				maxPages: LANE_PAGE_BUDGET,
			});
			if (progress.status === "running") return;
		}
	};
	try {
		await Promise.allSettled(lanes.map((l) => lane(l.ports)));
	} finally {
		await Promise.allSettled(lanes.map((l) => l.end()));
	}
}
