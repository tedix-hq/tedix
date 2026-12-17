import { RunnerPlanUsageSchema } from "@tedix/api-contract/schemas/runner-plan-usage";
import { agentTraits } from "./agent-traits";
import { readNativePlanLimits } from "./native-plan-limits";
import type { T3Status } from "./t3";
import { laneCommand } from "./lane-command";
import {
	closeSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	renameSync,
	statSync,
	readdirSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { laneChildEnv } from "./lane-child-env";
import {
	policyExecutors,
	type LocalExecutor,
	type RoutingPolicy,
} from "./lane-routing";
import {
	withPreviousUsage,
	type BudgetSnapshot,
	type ExecutorBudgets,
} from "./scheduler-pacing";
import { parseBudgetSignal } from "./scheduler-usage";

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
/** What each tool does and does not expose, in plain words. */
const USAGE_EXPOSURE: Partial<
	Record<LocalExecutor, (policy: RoutingPolicy) => string>
> = {
	codex: () =>
		"Codex plan usage is unavailable from app-server and session records.",
	"claude-code": () =>
		"Claude Code plan usage is unavailable from recent session records.",
	t3: () =>
		"The T3 runner reports quota per provider instance through its local server.",
	opencode: (policy) => {
		const provider = policy.opencodeModel?.split("/")[0];
		return `OpenCode plan usage is unavailable${provider ? `; the configured model runs on ${provider}` : ""} — cost comes from opencode stats.`;
	},
	antigravity: () => "Antigravity plan usage is unavailable from agy.",
	cursor: () =>
		"Cursor agent exposes no plan quota; usage is billed to the Cursor account.",
	devin: () =>
		"Devin CLI exposes usage only inside a session (`/usage`); there is no scriptable account read.",
	tedi: () => "Tedi exposes no plan quota.",
};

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

/** Prefer a fresh host reading, then the provider's own read-only API. */
export async function readExecutorBudgets(
	policy: RoutingPolicy,
	env = process.env,
	executors = policyExecutors(policy),
	probeHost?: () => Promise<T3Status>,
	refreshHostQuota = false,
): Promise<ExecutorBudgets> {
	const host = executors.some((executor) => agentTraits(executor).planLimits)
		? await probeHost?.().catch(() => undefined)
		: undefined;
	const entries = await Promise.all(
		executors.map(async (executor) => {
			const reader = agentTraits(executor).planLimits;
			const cost =
				reader?.probe === "opencode-server"
					? openCodeDailyCost(env)
					: undefined;
			let hostQuota: BudgetSnapshot | undefined;
			if (reader) {
				const providers = host?.providers.filter(
					(provider) =>
						provider.available &&
						(provider.driver ?? provider.id) === reader.driver,
				);
				// Several T3 profiles can use the same driver. A standalone lane cannot
				// infer which of those accounts pays for its turns.
				const provider = providers?.length === 1 ? providers[0] : undefined;
				const fresh = (reading: BudgetSnapshot | undefined) => {
					const now = Date.now();
					return (
						freshPlanReading(reading, now, policy.signalMaxAgeMs) &&
						reading.observedAt <= now
					);
				};
				let quota = provider?.quota?.("");
				if (
					(refreshHostQuota || (quota && !fresh(quota))) &&
					provider?.refreshQuota
				)
					quota = await provider.refreshQuota("").catch(() => undefined);
				if (quota && fresh(quota)) {
					const nativePlanUsage =
						!refreshHostQuota &&
						reader.backupCredits &&
						reader.probe &&
						!quota.credits
							? runnerPlanUsage(await readNativePlanLimits(reader.probe, env))
							: undefined;
					if (
						refreshHostQuota ||
						!reader.transcript ||
						nativePlanUsage ||
						quota.credits ||
						(!reader.backupCredits &&
							quota.windows?.some((window) => window.name === "5-hour"))
					)
						return [
							executor,
							{ ...quota, nativePlanUsage, estimatedCostUsd: await cost },
						] as const;
					hostQuota = quota;
				}
				const native =
					!hostQuota && reader.probe
						? await readNativePlanLimits(reader.probe, env)
						: undefined;
				if (native)
					return [
						executor,
						{ ...native, estimatedCostUsd: await cost },
					] as const;
			}
			let best: BudgetSnapshot = { source: "unknown", observedAt: Date.now() };
			let credits: BudgetSnapshot["credits"];
			const automatic =
				reader?.transcript === "sessions"
					? recentFiles(
							join(env.CODEX_HOME || join(homedir(), ".codex"), "sessions"),
							3,
						)
					: reader?.transcript === "projects"
						? recentFiles(
								join(
									env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"),
									"projects",
								),
								1,
							)
						: [];
			for (const path of [
				...automatic,
				...(policy.budgetFiles[executor] ?? []),
			]) {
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
					(best.source === "unknown" ||
						(saved.observedAt ?? 0) >= best.observedAt)
				)
					best = saved.previousUsage ? saved : withPreviousUsage(saved, best);
			} catch {
				/* No recorded run signal yet. */
			}
			if (credits) best.credits = credits;
			const estimatedCostUsd = await cost;
			if (hostQuota) {
				const nativePlanUsage =
					best.credits ||
					best.windows?.some((window) => window.name === "5-hour")
						? runnerPlanUsage(best)
						: undefined;
				return [
					executor,
					{ ...hostQuota, nativePlanUsage, estimatedCostUsd },
				] as const;
			}
			if (estimatedCostUsd !== undefined)
				best = { ...best, estimatedCostUsd, source: "native" };
			if (!best.plan && !best.windows?.length && !best.credits)
				best.note =
					USAGE_EXPOSURE[executor]?.(policy) ??
					"No usage reading is available for this tool.";
			return [executor, best] as const;
		}),
	);
	return Object.fromEntries(entries);
}

async function openCodeDailyCost(env: NodeJS.ProcessEnv) {
	const stats = await laneCommand("opencode", ["stats", "--days", "1"], {
		env: { ...laneChildEnv(env), OPENCODE_DISABLE_AUTOUPDATE: "true" },
		timeout: 5000,
		killSignal: "SIGKILL",
		maxBuffer: 128 * 1024,
	});
	const cost =
		stats.status === 0
			? stats.stdout.match(/Total Cost\s*[^\d]*\$([\d.]+)/i)
			: undefined;
	return cost ? Number(cost[1]) : undefined;
}

/** Share machine budget probes between dispatch passes for one minute. */
export function cachedExecutorBudgets(
	read = readExecutorBudgets,
	now = Date.now,
) {
	let cached:
		| {
				policy: RoutingPolicy;
				env: NodeJS.ProcessEnv | undefined;
				at: number;
				result: Promise<ExecutorBudgets>;
		  }
		| undefined;
	return (policy: RoutingPolicy, env?: NodeJS.ProcessEnv) => {
		if (
			cached?.policy === policy &&
			cached.env === env &&
			now() - cached.at < 60_000
		)
			return cached.result;
		const result = read(policy, env);
		cached = { policy, env, at: now(), result };
		result.catch(() => {
			if (cached?.result === result) cached = undefined;
		});
		return result;
	};
}
