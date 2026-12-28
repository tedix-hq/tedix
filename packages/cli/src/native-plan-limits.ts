import { sharedPlanProbe } from "./shared-plan-probe";
import { heavyCommand } from "./utility-clamp";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import * as z from "zod";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { codexAppServer } from "./codex-lane-thread";
import { laneChildEnv } from "./lane-child-env";
import { laneCommand } from "./lane-command";
import type { BudgetSnapshot, UsageWindow } from "./scheduler-budget";
import { parseBudgetSignal } from "./scheduler-usage";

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
	// A detached group survives a runner crash. Keep its leader reading a
	// private pipe: EOF on runner death kills only this probe's process group.
	const [command, args] = heavyCommand(
		executable,
		["serve", "--hostname", "127.0.0.1", "--port", "0"],
		{ env },
	);
	const child = spawn(
		"/bin/sh",
		[
			"-c",
			' "$@" </dev/null & read -r line; kill -KILL 0',
			"tedix-plan-probe",
			command,
			...args,
		],
		{
			cwd: homedir(),
			env: { ...env, OPENCODE_DISABLE_AUTOUPDATE: "true" },
			detached: true,
			stdio: ["pipe", "pipe", "ignore"],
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
		child.stdin.destroy();
		if (child.pid && child.exitCode === null && child.signalCode === null) {
			try {
				process.kill(-child.pid, "SIGKILL");
			} catch {}
		}
	}
}

const readers = {
	"app-server": ["codex", codexLimits],
	agy: ["agy", antigravityLimits],
	"opencode-server": ["opencode", openCodeLimits],
} as const;

export async function readNativePlanLimits(
	source: keyof typeof readers,
	env: NodeJS.ProcessEnv,
	refresh = false,
): Promise<BudgetSnapshot | undefined> {
	const [command, read] = readers[source];
	const executable = Bun.which(command, { PATH: env.PATH ?? "" });
	if (!executable) return undefined;
	try {
		const sample = () =>
			read(executable, laneChildEnv(env)).catch(() => undefined);
		return refresh
			? await sample()
			: await sharedPlanProbe(source + ":" + executable, env, sample);
	} catch {
		return undefined;
	}
}
