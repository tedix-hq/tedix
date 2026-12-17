import {
	type Dirent,
	lstatSync,
	readdirSync,
	readFileSync,
	realpathSync,
	statSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import {
	readRetentionConfig,
	REGENERABLE_DIRECTORIES,
	tedixConfigDir,
} from "./lane-retention-config";
import { kernelProcessCwd, kernelProcessTable } from "./process-facts";

/** The source repositories the configured runners check work out from. */
export function runnerSources(configDir: string): string[] {
	try {
		const raw = JSON.parse(
			readFileSync(join(configDir, "supervisor-runners.json"), "utf8"),
		);
		return (Array.isArray(raw?.runners) ? raw.runners : [])
			.map((runner: { repo?: unknown }) => runner?.repo)
			.filter((repo: unknown): repo is string => typeof repo === "string");
	} catch {
		return [];
	}
}

export function alive(pid: number): boolean {
	try {
		process.kill(-pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

/* Run folder classification */

const LIVE_PHASES = new Set([
	"preparing",
	"admitted",
	"running",
	"settling",
	"paused",
]);
const TERMINAL_PHASES = new Set(["settled", "failed"]);
export const EXPIRED_SUFFIX = /\.expired-\d+$/;
export const RUN_CHECKOUT =
	/^(?:repo|task)(?:-\d+)?$|^repo\.orphan-|^lane-[a-f0-9-]{36}$/;
const RECEIPT_NAME = /^([0-9a-fA-F-]{36})-(\d+)\.json$/;

export interface RunReceipt {
	name: string;
	endedAt?: number;
	phase?: string;
	outcome?: string;
	pid?: number;
	repo?: string;
	session?: string;
	attemptId?: string;
	mtimeMs: number;
	settledAt?: number;
}

export function readReceipts(dispatcherDir: string): RunReceipt[] {
	const receipts: RunReceipt[] = [];
	let names: string[] = [];
	try {
		names = readdirSync(dispatcherDir);
	} catch {
		return receipts;
	}
	for (const name of names) {
		if (!RECEIPT_NAME.test(name)) continue;
		const path = join(dispatcherDir, name);
		let row: Record<string, unknown>;
		let mtimeMs: number;
		try {
			row = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
			mtimeMs = statSync(path).mtimeMs;
		} catch {
			continue;
		}
		receipts.push({
			name: name.slice(0, -".json".length),
			phase: typeof row.phase === "string" ? row.phase : undefined,
			outcome: typeof row.outcome === "string" ? row.outcome : undefined,
			pid: typeof row.pid === "number" ? row.pid : undefined,
			repo: typeof row.repo === "string" ? row.repo : undefined,
			session: typeof row.session === "string" ? row.session : undefined,
			attemptId: typeof row.attemptId === "string" ? row.attemptId : undefined,
			mtimeMs,
			settledAt:
				typeof row.retentionSettledAt === "number"
					? row.retentionSettledAt
					: undefined,
		});
	}
	return receipts;
}

/** Newest mtime under `root`, pruning regenerable folders, `.git` and trash. */
export function newestActivity(root: string): number {
	let newest = 0;
	let seen = 0;
	const stack = [root];
	while (stack.length && seen < 20_000) {
		const dir = stack.pop()!;
		let entries: Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (++seen > 20_000) return newest;
			const path = join(dir, entry.name);
			let mtimeMs: number;
			try {
				mtimeMs = lstatSync(path).mtimeMs;
			} catch {
				continue;
			}
			if (mtimeMs > newest) newest = mtimeMs;
			if (
				entry.isDirectory() &&
				entry.name !== ".git" &&
				!entry.name.startsWith(".compact-trash") &&
				!REGENERABLE_DIRECTORIES.has(entry.name)
			)
				stack.push(path);
		}
	}
	return newest;
}

export function runDirectories(dir: string): string[] {
	try {
		return readdirSync(dir, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name)
			.sort();
	} catch {
		return [];
	}
}

/** True when a process reports `root` (or inside it) as its working directory. */
export async function pathInUse(root: string): Promise<boolean> {
	let canonical = resolve(root);
	try {
		// The kernel reports a working directory without symlinks (/private/var).
		canonical = realpathSync(canonical);
	} catch {}
	const table = kernelProcessTable();
	if (!table) {
		// Without kernel facts any process could be inside; stay safe.
		return true;
	}
	for (const row of table) {
		if (row.pid === process.pid) continue;
		try {
			const cwd = kernelProcessCwd(row.pid);
			if (cwd === canonical || cwd?.startsWith(`${canonical}${sep}`))
				return true;
		} catch {}
	}
	return false;
}

export function liveReceipt(receipt: RunReceipt): boolean {
	return LIVE_PHASES.has(receipt.phase ?? "");
}

export type EndedReceiptTime = (
	path: string,
	receipt: RunReceipt,
) => number | undefined;

export interface RunnerPlan {
	runsDir: string;
	receipts: Map<string, RunReceipt>;
	liveNames: Set<string>;
	liveRunDirs: Set<string>;
}

export function planRunner(
	dispatcherDir: string,
	endedTime?: EndedReceiptTime,
): RunnerPlan {
	const receipts = new Map<string, RunReceipt>();
	const liveNames = new Set<string>();
	const liveRunDirs = new Set<string>();
	const runsDir = resolve(join(dispatcherDir, "runs"));
	for (const receipt of readReceipts(dispatcherDir)) {
		receipts.set(receipt.name, receipt);
		receipt.endedAt = endedTime?.(
			join(dispatcherDir, `${receipt.name}.json`),
			receipt,
		);
		const runPath = receipt.repo ? resolve(dirname(receipt.repo)) : undefined;
		const actualRun =
			runPath && dirname(runPath) === runsDir ? runPath : undefined;
		if (actualRun) receipts.set(basename(actualRun), receipt);
		if (
			(!liveReceipt(receipt) || receipt.endedAt !== undefined) &&
			!(receipt.pid && alive(receipt.pid))
		)
			continue;
		liveNames.add(receipt.name);
		if (actualRun) liveRunDirs.add(actualRun);
	}
	return {
		runsDir: join(dispatcherDir, "runs"),
		receipts,
		liveNames,
		liveRunDirs,
	};
}

export function settledTime(
	receipt: RunReceipt | undefined,
): number | undefined {
	if (receipt && TERMINAL_PHASES.has(receipt.phase ?? ""))
		return receipt.settledAt ?? receipt.mtimeMs;
}

/**
 * Under disk pressure more runs count as ended. A deferred run whose Attempt
 * already settled: its checkout only waits for a retry, which can provision
 * again, and one that failed or was cancelled counts from its last write when
 * no settle time was recorded. A live-phase receipt nothing runs behind
 * counts from its last write too.
 */
export function pressureSettledTime(
	receipt: RunReceipt | undefined,
): number | undefined {
	const settled = settledTime(receipt);
	if (settled !== undefined) return settled;
	if (!receipt) return;
	if (receipt.endedAt !== undefined) return receipt.endedAt;
	if (receipt.phase !== "deferred" || !receipt.outcome) return;
	if (receipt.settledAt !== undefined) return receipt.settledAt;
	if (receipt.outcome === "failed" || receipt.outcome === "cancelled")
		return receipt.mtimeMs;
}

/**
 * The state of each run folder of one dispatcher, from its receipt: the
 * phase it recorded, `-stale` when a live phase has no live process,
 * `expired` for a folder retention set aside, `no-receipt` when none matches.
 */
export function runFolderStates(dispatcherDir: string): Map<string, string> {
	const plan = planRunner(dispatcherDir);
	const states = new Map<string, string>();
	for (const name of runDirectories(plan.runsDir)) {
		const receipt = plan.receipts.get(name);
		const phase = receipt?.phase ?? "no-receipt";
		states.set(
			name,
			EXPIRED_SUFFIX.test(name)
				? "expired"
				: receipt?.pid !== undefined &&
					  LIVE_PHASES.has(phase) &&
					  !alive(receipt.pid)
					? `${phase}-stale`
					: phase,
		);
	}
	return states;
}

/** Find deadlines newer than the last pass, without walking checkouts. */
export function nextRetentionDeadline(
	env: NodeJS.ProcessEnv,
	after: number,
	before: number,
): number {
	const configDir = tedixConfigDir(env);
	const config = readRetentionConfig(env, configDir);
	const dispatchers = join(configDir, "dispatchers");
	let next = before;
	for (const name of runDirectories(dispatchers)) {
		for (const receipt of readReceipts(join(dispatchers, name))) {
			const at = settledTime(receipt);
			if (at === undefined) continue;
			for (const delay of [config.compactAfterMs, config.expireAfterMs]) {
				const deadline = at + delay;
				if (deadline > after && deadline < next) next = deadline;
			}
		}
	}
	return next;
}
