import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import * as z from "zod";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { codexAppServer } from "./codex-lane-thread";
import { laneChildEnv } from "./lane-child-env";
import { laneCommand } from "./lane-command";
import {
	parseBudgetSignal,
	type BudgetSnapshot,
	type UsageWindow,
} from "./lane-routing";

function resetTime(value: unknown): number | undefined {
	const at =
		typeof value === "number"
			? value < 1e12
				? value * 1000
				: value
			: typeof value === "string"
				? Date.parse(value)
				: NaN;
	return Number.isFinite(at) && at > 0 ? at : undefined;
}

export function quotaSnapshot(
	readingSource: NonNullable<BudgetSnapshot["readingSource"]>,
	observedAt: number,
	windows: UsageWindow[],
	plan?: string,
	credits?: BudgetSnapshot["credits"],
): BudgetSnapshot | undefined {
	const usage = windows.flatMap((window) =>
		window.usedPercent === undefined ? [] : [window.usedPercent],
	);
	if (!usage.length && !credits) return undefined;
	const resetAt = Math.max(0, ...windows.map((window) => window.resetAt ?? 0));
	return {
		source: "native",
		readingSource,
		observedAt,
		...(plan && { plan }),
		...(credits && { credits }),
		windows,
		...(resetAt && { resetAt }),
		...(usage.length && {
			remainingPercent: 100 - Math.max(...usage),
			remainingFromWindows: true,
		}),
	};
}

export function codexQuota(signal: unknown, plan?: string) {
	if (!isRecord(signal)) return undefined;
	const byId = isRecord(signal.rateLimitsByLimitId)
		? signal.rateLimitsByLimitId.codex
		: undefined;
	const limits = byId ?? signal.rateLimits;
	if (!isRecord(limits)) return undefined;
	const parsed = parseBudgetSignal({
		...limits,
		planType: limits.planType ?? plan,
	});
	return quotaSnapshot(
		"app-server",
		parsed.observedAt,
		parsed.windows ?? [],
		parsed.plan,
		parsed.credits,
	);
}

async function codexLimits(executable: string, env: NodeJS.ProcessEnv) {
	const server = codexAppServer(executable, homedir(), env, {}, 5_000);
	server.child.stderr.resume();
	try {
		await server.initialize();
		const result = await server.call("account/read", { refreshToken: false });
		const account = isRecord(result) ? result.account : undefined;
		if (!isRecord(account) || account.type === "apiKey") return undefined;
		return codexQuota(
			await server.call("account/rateLimits/read", {}),
			typeof account.planType === "string" ? account.planType : undefined,
		);
	} finally {
		server.close();
	}
}

function usageWindow(
	name: string,
	used: unknown,
	reset?: unknown,
	durationMinutes?: number,
): UsageWindow[] {
	if (typeof used !== "number" || !Number.isFinite(used)) return [];
	return [
		{
			name,
			usedPercent: Math.min(100, Math.max(0, used)),
			resetAt: resetTime(reset),
			durationMinutes,
		},
	];
}

export function claudeQuota(usage: unknown, plan?: string) {
	if (
		!isRecord(usage) ||
		usage.rate_limits_available !== true ||
		!isRecord(usage.rate_limits)
	)
		return undefined;
	const limits = usage.rate_limits;
	const windows = [
		...usageWindow(
			"5-hour",
			isRecord(limits.five_hour) ? limits.five_hour.utilization : undefined,
			isRecord(limits.five_hour) ? limits.five_hour.resets_at : undefined,
			300,
		),
		...usageWindow(
			"Weekly",
			isRecord(limits.seven_day) ? limits.seven_day.utilization : undefined,
			isRecord(limits.seven_day) ? limits.seven_day.resets_at : undefined,
			10080,
		),
	];
	if (Array.isArray(limits.model_scoped))
		for (const entry of limits.model_scoped)
			if (isRecord(entry) && typeof entry.display_name === "string")
				windows.push(
					...usageWindow(
						entry.display_name,
						entry.utilization,
						entry.resets_at,
					),
				);
	const extra = limits.extra_usage;
	if (isRecord(extra) && extra.is_enabled === true) {
		const percent =
			typeof extra.used_credits === "number" &&
			typeof extra.monthly_limit === "number" &&
			extra.monthly_limit > 0
				? (100 * extra.used_credits) / extra.monthly_limit
				: extra.utilization;
		windows.push(...usageWindow("Monthly spend", percent, undefined, 43200));
	}
	return quotaSnapshot("sdk", Date.now(), windows, plan);
}

async function claudeLimits(executable: string, env: NodeJS.ProcessEnv) {
	const { query } = await import("@anthropic-ai/claude-agent-sdk");
	const abortController = new AbortController();
	const deadline = setTimeout(() => abortController.abort(), 12_000);
	try {
		const q = query({
			// Initialization and get_usage run over the local control channel without a turn.
			// oxlint-disable-next-line require-yield
			prompt: (async function* () {
				await new Promise<void>((resolve) =>
					abortController.signal.addEventListener("abort", () => resolve(), {
						once: true,
					}),
				);
			})(),
			options: {
				pathToClaudeCodeExecutable: executable,
				abortController,
				persistSession: false,
				cwd: homedir(),
				env: {
					...env,
					ENABLE_CLAUDEAI_MCP_SERVERS: "false",
					CLAUDE_CODE_AUTO_CONNECT_IDE: "0",
				},
				settings: { disableAllHooks: true },
				settingSources: ["user"],
				strictMcpConfig: true,
				mcpServers: {},
				allowedTools: [],
			},
		});
		const init = await q.initializationResult();
		const usage =
			await q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({
				skipBehaviors: true,
			});
		return claudeQuota(usage, init.account?.subscriptionType);
	} finally {
		clearTimeout(deadline);
		abortController.abort();
	}
}

const agyOutput = z.object({
	status: z.literal("SUCCESS"),
	command: z.object({
		name: z.literal("usage"),
		data: z.object({
			groups: z.array(
				z.object({
					name: z.string().optional(),
					buckets: z
						.array(
							z.object({
								name: z.string().optional(),
								window: z.string().optional(),
								remaining_fraction: z.number().optional(),
								reset_time: z.string().optional(),
							}),
						)
						.optional(),
				}),
			),
		}),
	}),
});

async function antigravityLimits(executable: string, env: NodeJS.ProcessEnv) {
	const result = await laneCommand(executable, ["usage", "--json"], {
		env,
		cwd: homedir(),
		timeout: 12_000,
		killSignal: "SIGKILL",
		maxBuffer: 256 * 1024,
	});
	if (result.status !== 0) return undefined;
	const parsed = agyOutput.safeParse(JSON.parse(result.stdout));
	if (!parsed.success) return undefined;
	const windows = parsed.data.command.data.groups.flatMap((group) =>
		(group.buckets ?? []).flatMap((bucket) => {
			const weekly = bucket.window === "weekly";
			const session = bucket.window === "5h";
			const window = weekly
				? "Weekly"
				: session
					? "5-hour"
					: (bucket.name ?? "Quota");
			return usageWindow(
				`${group.name || "Antigravity"} · ${window}`,
				bucket.remaining_fraction === undefined
					? undefined
					: (1 - bucket.remaining_fraction) * 100,
				bucket.reset_time,
				weekly ? 10080 : session ? 300 : undefined,
			);
		}),
	);
	return quotaSnapshot("agy", Date.now(), windows);
}

const openCodeMeter = z.object({ percent: z.number(), resetsAt: z.number() });
const openCodeOutput = z.object({
	data: z
		.object({
			go: z
				.object({
					rolling: openCodeMeter,
					weekly: openCodeMeter,
					monthly: openCodeMeter,
				})
				.optional(),
			budgets: z.array(
				z.object({
					id: z.string(),
					spent: z.number(),
					limit: z.number(),
					resetsAt: z.number(),
				}),
			),
		})
		.nullable(),
});

async function openCodeLimits(executable: string, env: NodeJS.ProcessEnv) {
	const child = spawn(
		executable,
		["serve", "--hostname", "127.0.0.1", "--port", "0"],
		{
			cwd: homedir(),
			env: { ...env, OPENCODE_DISABLE_AUTOUPDATE: "true" },
			detached: true,
			stdio: ["ignore", "pipe", "ignore"],
		},
	);
	const lines = createInterface({ input: child.stdout });
	const signal = AbortSignal.timeout(8_000);
	try {
		const port = await new Promise<string | undefined>((resolve) => {
			signal.addEventListener("abort", () => resolve(undefined), {
				once: true,
			});
			child.once("error", () => resolve(undefined));
			child.once("exit", () => resolve(undefined));
			lines.on("line", (line) => {
				const match = line.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/i);
				if (match) resolve(match[1]);
			});
		});
		if (!port || signal.aborted) return undefined;
		const response = await fetch(
			`http://127.0.0.1:${port}/api/experimental/usage/limits`,
			{
				signal,
				redirect: "error",
				...(env.OPENCODE_SERVER_PASSWORD && {
					headers: {
						Authorization: `Basic ${Buffer.from(
							`${env.OPENCODE_SERVER_USERNAME ?? "opencode"}:${env.OPENCODE_SERVER_PASSWORD}`,
						).toString("base64")}`,
					},
				}),
			},
		);
		if (!response.ok) return undefined;
		const data = openCodeOutput.parse(await response.json()).data;
		if (!data) return undefined;
		const windows = (data.budgets ?? []).flatMap((budget) =>
			usageWindow(
				budget.id,
				budget.limit <= 0 ? 100 : (100 * budget.spent) / budget.limit,
				budget.resetsAt,
			),
		);
		if (data.go) {
			windows.push(
				...usageWindow(
					"Rolling",
					data.go.rolling.percent,
					data.go.rolling.resetsAt,
				),
				...usageWindow(
					"Weekly",
					data.go.weekly.percent,
					data.go.weekly.resetsAt,
					10080,
				),
				...usageWindow(
					"Monthly",
					data.go.monthly.percent,
					data.go.monthly.resetsAt,
					43200,
				),
			);
		}
		return quotaSnapshot(
			"opencode-server",
			Date.now(),
			windows,
			data.go ? "Go" : undefined,
		);
	} finally {
		lines.close();
		if (child.pid && child.exitCode === null && child.signalCode === null) {
			try {
				process.kill(-child.pid, "SIGKILL");
			} catch {}
		}
	}
}

const readers = {
	"app-server": ["codex", codexLimits],
	sdk: ["claude", claudeLimits],
	agy: ["agy", antigravityLimits],
	"opencode-server": ["opencode", openCodeLimits],
} as const;

export async function readNativePlanLimits(
	source: keyof typeof readers,
	env: NodeJS.ProcessEnv,
): Promise<BudgetSnapshot | undefined> {
	const [command, read] = readers[source];
	const executable = Bun.which(command, { PATH: env.PATH ?? "" });
	if (!executable) return undefined;
	try {
		return await read(executable, laneChildEnv(env));
	} catch {
		return undefined;
	}
}
