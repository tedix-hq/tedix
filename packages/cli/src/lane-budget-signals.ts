import { RunnerPlanUsageSchema } from "@tedix/api-contract/schemas/runner-plan-usage";
import {
	closeSync,
	mkdirSync,
	openSync,
	readFileSync,
	readdirSync,
	readSync,
	renameSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentTraits } from "./agent-trait-types";
import type { LocalExecutor } from "./lane-routing";
import type { BudgetSnapshot } from "./scheduler-budget";
import { parseBudgetSignal, withPreviousUsage } from "./scheduler-usage";

function configDir(env: NodeJS.ProcessEnv): string {
	return env.TEDIX_CONFIG_DIR || join(homedir(), ".tedix");
}

function usageSignalPath(env: NodeJS.ProcessEnv, executor: LocalExecutor) {
	return join(configDir(env), "tool-usage", `${executor}.json`);
}

/** Keep the freshest usage a tool reported during a run, for later reads. */
export function recordExecutorUsageSignal(
	executor: LocalExecutor,
	signal: unknown,
	env = process.env,
) {
	try {
		let snapshot = parseBudgetSignal(signal);
		if (snapshot.source === "unknown") return;
		if (
			snapshot.credits ||
			snapshot.windows?.some(({ usedPercent }) => usedPercent !== undefined)
		)
			snapshot.readingSource = "run-event";
		snapshot.observedAt = Date.now();
		const path = usageSignalPath(env, executor);
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		try {
			const prior = JSON.parse(readFileSync(path, "utf8")) as BudgetSnapshot;
			if (
				typeof prior.observedAt === "number" &&
				prior.observedAt > snapshot.observedAt
			)
				return;
			if (!snapshot.credits && prior.credits) snapshot.credits = prior.credits;
			snapshot = withPreviousUsage(snapshot, prior);
		} catch {
			/* No earlier signal or an unreadable one; the new one wins. */
		}
		const temporary = `${path}.${process.pid}.tmp`;
		writeFileSync(temporary, JSON.stringify(snapshot), { mode: 0o600 });
		renameSync(temporary, path);
	} catch {
		/* Recording usage never affects the run that reported it. */
	}
}

function tail(path: string) {
	const fd = openSync(path, "r");
	try {
		const size = statSync(path).size;
		const bytes = Buffer.alloc(Math.min(size, 128 * 1024));
		readSync(fd, bytes, 0, bytes.length, size - bytes.length);
		return bytes.toString();
	} finally {
		closeSync(fd);
	}
}

function recentFiles(root: string, depth: number): string[] {
	try {
		const paths = readdirSync(root)
			.map((name) => join(root, name))
			.map((path) => ({ path, stat: statSync(path) }))
			.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs)
			.slice(0, 3);
		return paths.flatMap(({ path, stat }) =>
			stat.isDirectory() && depth > 0
				? recentFiles(path, depth - 1)
				: stat.isFile() && path.endsWith(".jsonl")
					? [path]
					: [],
		);
	} catch {
		return [];
	}
}

export function readFileBudgetSnapshot(
	executor: LocalExecutor,
	transcript: NonNullable<AgentTraits["planLimits"]>["transcript"],
	budgetFiles: readonly string[],
	env: NodeJS.ProcessEnv,
): BudgetSnapshot {
	let best: BudgetSnapshot = { source: "unknown", observedAt: Date.now() };
	let credits: BudgetSnapshot["credits"];
	const automatic =
		transcript === "sessions"
			? recentFiles(
					join(env.CODEX_HOME || join(homedir(), ".codex"), "sessions"),
					3,
				)
			: transcript === "projects"
				? recentFiles(
						join(
							env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"),
							"projects",
						),
						1,
					)
				: [];
	for (const path of [...automatic, ...budgetFiles]) {
		try {
			const text = tail(path);
			const observedAt = statSync(path).mtimeMs;
			let records: string[];
			try {
				JSON.parse(text);
				records = [text];
			} catch {
				records = text.trim().split("\n");
			}
			for (const line of records) {
				try {
					const event = JSON.parse(line);
					const timestamp =
						typeof event.timestamp === "string"
							? Date.parse(event.timestamp)
							: observedAt;
					const limits =
						event.payload?.rate_limits ??
						event.rate_limit_info ??
						event.apiErrorParams?.rate_limit_info ??
						event.quotaLimits;
					const snapshot = parseBudgetSignal(
						limits ?? event,
						Number.isFinite(timestamp) ? timestamp : observedAt,
					);
					if (limits && snapshot.source === "native")
						snapshot.readingSource = "transcript";
					if (
						snapshot.credits &&
						(!credits || snapshot.credits.observedAt >= credits.observedAt)
					)
						credits = snapshot.credits;
					if (
						snapshot.source !== "unknown" &&
						(best.source === "unknown" ||
							snapshot.observedAt >= best.observedAt)
					)
						best = withPreviousUsage(snapshot, best);
				} catch {
					/* A partial first/last transcript line is not a usage signal. */
				}
			}
		} catch {
			/* Missing native usage is unknown, never an inferred allowance. */
		}
	}

	try {
		const saved = JSON.parse(
			readFileSync(usageSignalPath(env, executor), "utf8"),
		) as BudgetSnapshot;
		if (
			saved?.credits &&
			(!credits || saved.credits.observedAt >= credits.observedAt)
		)
			credits = saved.credits;
		if (
			saved &&
			saved.source !== "unknown" &&
			(best.source === "unknown" || (saved.observedAt ?? 0) >= best.observedAt)
		)
			best = saved.previousUsage ? saved : withPreviousUsage(saved, best);
	} catch {
		/* No recorded run signal yet. */
	}
	if (credits) best.credits = credits;
	return best;
}

export function freshPlanReading(
	snapshot: BudgetSnapshot | undefined,
	at: number,
	maxAgeMs: number,
): snapshot is BudgetSnapshot & {
	readingSource: NonNullable<BudgetSnapshot["readingSource"]>;
} {
	return (
		!!snapshot?.readingSource &&
		Number.isFinite(snapshot.observedAt) &&
		Math.abs(at - snapshot.observedAt) <= maxAgeMs
	);
}

/** Strip routing state, account identifiers and provider-specific payloads. */
export function runnerPlanUsage(snapshot: BudgetSnapshot | undefined) {
	if (!snapshot?.readingSource) return undefined;
	return RunnerPlanUsageSchema.safeParse({
		source: snapshot.readingSource,
		observedAt: Math.trunc(snapshot.observedAt),
		plan: snapshot.plan?.slice(0, 100),
		windows: (snapshot.windows ?? [])
			.filter(
				(window) =>
					!(
						snapshot.credits &&
						window.name === "Credits" &&
						window.usedPercent === undefined
					),
			)
			.slice(0, 32)
			.map((window) => ({
				name: window.name.slice(0, 150),
				usedPercent: window.usedPercent,
				resetAt:
					window.resetAt && Number.isFinite(window.resetAt)
						? Math.trunc(window.resetAt)
						: undefined,
				durationMinutes: window.durationMinutes,
			})),
		credits: snapshot.credits,
	}).data;
}
