import { AgentUnavailable } from "./agent-unavailable";
import { spawn } from "node:child_process";
import { laneCommand } from "./lane-command";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { isHostSessionId } from "@tedix/api-contract/utils/host-session-id";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import { laneChildEnv } from "./lane-child-env";
import { assertDevinProjectHooks } from "./devin-lane-security";
import { writeDevinLaneConfig } from "./devin-config";

export function isDevinSessionBusy(error: unknown) {
	return /Session ['"][^'"\r\n]+['"] is already open in another process \(PID \d+\)/i.test(
		String(error),
	);
}

type DevinAvailability =
	| { available: true }
	| { available: false; reason: string };

export async function devinAvailability(
	executable = "devin",
	timeoutMs = 30_000,
): Promise<DevinAvailability> {
	// Non-TTY status checks can take over ten seconds even when signed in.
	const result = await laneCommand(executable, ["auth", "status"], {
		env: laneChildEnv(),
		encoding: "utf8",
		timeout: timeoutMs,
	});
	if (result.error) {
		const code = (result.error as NodeJS.ErrnoException).code;
		return {
			available: false,
			reason:
				code === "ETIMEDOUT"
					? `Devin auth status probe timed out after ${timeoutMs} ms`
					: code === "ENOENT"
						? "Devin executable not found"
						: `Devin auth status probe failed (${code ?? "unknown error"})`,
		};
	}
	const output = result.stdout + result.stderr;
	if (/not (?:logged|authenticated)|logged out/i.test(output))
		return { available: false, reason: "Devin is logged out" };
	if (result.status !== 0)
		return {
			available: false,
			reason: `Devin auth status probe failed (${result.signal ? `signal ${result.signal}` : `exit ${result.status}`})`,
		};
	if (!/\blogged in\b|\bauthenticated\b/i.test(result.stdout))
		return {
			available: false,
			reason: "Devin auth status did not confirm a login",
		};
	return { available: true };
}

export async function devinSessionIds(
	cwd: string,
	executable = "devin",
): Promise<string[]> {
	const result = await laneCommand(executable, ["list", "--format", "json"], {
		cwd,
		env: laneChildEnv(),
		encoding: "utf8",
		timeout: 10_000,
	});
	if (result.status !== 0) throw new Error("Devin session listing failed");
	const value = JSON.parse(result.stdout);
	const rows = Array.isArray(value) ? value : value.sessions;
	if (!Array.isArray(rows)) throw new Error("Unexpected Devin session listing");
	return rows.map((row) => {
		const id = row.id ?? row.sessionId ?? row.session_id;
		if (!isHostSessionId(id))
			throw new Error("Invalid Devin native session id");
		return id;
	});
}

const ALIAS_MODELS = new Set(["opus", "sonnet", "swe", "codex", "gemini"]);
const EFFORT_RE = /^(none|low|medium|high|xhigh|max)$/;
const VARIANT_RE =
	/^(?<base>.+?)-(?<effort>none|low|medium|high|xhigh|max)(?:-(?<speed>fast|priority|lightning))?(?<sidekick>-sidekick-.+)?$/;

function extractOptionValues(options: unknown): string[] {
	if (!Array.isArray(options)) return [];
	const values: string[] = [];
	for (const entry of options) {
		const record = asRecord(entry);
		if (!record) continue;
		if (typeof record.value === "string" && record.value) {
			values.push(record.value);
		} else if (Array.isArray(record.options)) {
			values.push(...extractOptionValues(record.options));
		}
	}
	return values;
}

interface DevinModelState {
	configId?: string;
	current?: string;
	available: string[];
	thoughtLevelConfigId?: string;
	thoughtLevel?: string;
	speedConfigId?: string;
	speed?: string;
	resolved?: string;
}

function composeDevinModelId(state: {
	current?: string;
	thoughtLevel?: string;
	speed?: string;
}): string | undefined {
	if (!state.current) return undefined;
	const match = VARIANT_RE.exec(state.current);
	if (!match?.groups) return state.current;
	const base = match.groups.base!;
	const effort =
		state.thoughtLevel && EFFORT_RE.test(state.thoughtLevel)
			? state.thoughtLevel
			: match.groups.effort!;
	const sidekick = match.groups.sidekick ?? "";
	let speedSuffix = match.groups.speed ? `-${match.groups.speed}` : "";
	if (state.speed === "standard") {
		speedSuffix = "";
	} else if (state.speed === "ultrafast") {
		speedSuffix = "-lightning";
	} else if (state.speed === "fast") {
		speedSuffix =
			base.startsWith("gpt-") || (base.startsWith("fusion-gpt-") && !sidekick)
				? "-priority"
				: "-fast";
	}
	return `${base}-${effort}${speedSuffix}${sidekick}`;
}

function readDevinModelState(
	payload: Record<string, unknown>,
): DevinModelState {
	const options = Array.isArray(payload.configOptions)
		? payload.configOptions.map(asRecord)
		: [];
	const modelOption = options.find((option) => option?.category === "model");
	const thoughtOption = options.find(
		(option) =>
			option?.category === "thought_level" || option?.id === "thought_level",
	);
	const speedOption = options.find((option) => option?.id === "speed");
	const configId =
		typeof modelOption?.id === "string" && modelOption.id
			? modelOption.id
			: undefined;
	const currentValue =
		asRecord(payload.models)?.currentModelId ?? modelOption?.currentValue;
	const current =
		typeof currentValue === "string" && currentValue ? currentValue : undefined;
	const available = extractOptionValues(modelOption?.options);
	const thoughtLevelConfigId =
		typeof thoughtOption?.id === "string" && thoughtOption.id
			? thoughtOption.id
			: undefined;
	const thoughtLevel =
		typeof thoughtOption?.currentValue === "string" &&
		thoughtOption.currentValue
			? thoughtOption.currentValue
			: undefined;
	const speedConfigId =
		typeof speedOption?.id === "string" && speedOption.id
			? speedOption.id
			: undefined;
	const speed =
		typeof speedOption?.currentValue === "string" && speedOption.currentValue
			? speedOption.currentValue
			: undefined;
	return {
		configId,
		current,
		available,
		thoughtLevelConfigId,
		thoughtLevel,
		speedConfigId,
		speed,
		resolved: composeDevinModelId({ current, thoughtLevel, speed }),
	};
}

function mergeDevinModelState(
	previous: DevinModelState,
	next: DevinModelState,
): DevinModelState {
	const merged = {
		configId: next.configId ?? previous.configId,
		current: next.current ?? previous.current,
		available: next.available.length ? next.available : previous.available,
		thoughtLevelConfigId:
			next.thoughtLevelConfigId ?? previous.thoughtLevelConfigId,
		thoughtLevel: next.thoughtLevel ?? previous.thoughtLevel,
		speedConfigId: next.speedConfigId ?? previous.speedConfigId,
		speed: next.speed ?? previous.speed,
	};
	return { ...merged, resolved: composeDevinModelId(merged) };
}

function findMatchingFamilyOption(
	requestedModel: string,
	available: string[],
):
	| {
			modelOption: string;
			thoughtLevel?: string;
			speed?: string;
	  }
	| undefined {
	if (available.includes(requestedModel)) {
		return { modelOption: requestedModel };
	}
	const requested = VARIANT_RE.exec(requestedModel);
	if (!requested?.groups) return undefined;
	const targetBase = requested.groups.base!;
	const targetSidekick = requested.groups.sidekick ?? "";
	const match = available.find((candidate) => {
		const parsed = VARIANT_RE.exec(candidate);
		return (
			parsed?.groups?.base === targetBase &&
			(parsed.groups.sidekick ?? "") === targetSidekick
		);
	});
	if (!match) return undefined;
	const speed =
		requested.groups.speed === "lightning"
			? "ultrafast"
			: requested.groups.speed === "fast" ||
				  requested.groups.speed === "priority"
				? "fast"
				: "standard";
	return {
		modelOption: match,
		thoughtLevel: requested.groups.effort,
		speed,
	};
}

function formatAvailableModels(available: string[]): string {
	if (!available.length) return "";
	if (available.length <= 8) return `; available: ${available.join(", ")}`;
	return `; ${available.length} models available (e.g. ${available.slice(0, 5).join(", ")})`;
}

function formatAcpError(error: unknown): string {
	const text = error instanceof Error ? error.message : String(error);
	try {
		const parsed = asRecord(JSON.parse(text));
		if (parsed) {
			const message =
				typeof parsed.message === "string" ? parsed.message : undefined;
			const data =
				typeof parsed.data === "string"
					? parsed.data
					: parsed.data !== undefined
						? JSON.stringify(parsed.data)
						: undefined;
			if (message && data) return `${message}: ${data}`;
			if (data) return data;
			if (message) return message;
		}
	} catch {
		/* Not a JSON-encoded ACP error. */
	}
	return text;
}

/** ACP session/new allocates identity and resolves the model without session/prompt. */
export async function createDevinLaneThread(
	cwd: string,
	executable = "devin",
	model?: string,
	timeoutMs = 30_000,
	resume?: string,
) {
	await assertDevinProjectHooks(cwd);
	const requestedModel = model?.trim() || undefined;
	// ACP's agentInfo can contain a development placeholder rather than the CLI release.
	const release = await laneCommand(executable, ["--version"], {
		cwd,
		env: laneChildEnv(),
		encoding: "utf8",
		timeout: timeoutMs,
	});
	const version = release.stdout
		?.trim()
		.match(/^devin (\d+\.\d+\.\d+\S*)\b/)?.[1];
	if (release.status !== 0 || !version)
		throw new Error("Devin CLI version unavailable; no model turn launched");
	const configHome = mkdtempSync(join(tmpdir(), "tedix-devin-metadata-"));
	const config = join(configHome, "devin/config.json");
	await writeDevinLaneConfig(config, cwd);
	const child = spawn(
		executable,
		["acp", ...(!resume && requestedModel ? ["--model", requestedModel] : [])],
		{
			cwd,
			env: { ...laneChildEnv(), XDG_CONFIG_HOME: configHome },
			stdio: ["pipe", "pipe", "pipe"],
		},
	);
	const lines = createInterface({ input: child.stdout });
	const latestConfigOptions = new Map<string, unknown[]>();
	const pending = new Map<
		number,
		{
			resolve: (value: Record<string, unknown>) => void;
			reject: (error: Error) => void;
		}
	>();
	const rejectAll = (error: Error) => {
		for (const request of pending.values()) request.reject(error);
		pending.clear();
	};
	child.on("error", rejectAll);
	child.on("exit", () =>
		rejectAll(new Error("Devin metadata process exited before admission")),
	);
	child.stdin.on("error", rejectAll);
	child.stderr.resume();
	lines.on("line", (line) => {
		try {
			const message = JSON.parse(line);
			if (message.method === "session/update") {
				const params = asRecord(message.params);
				const update = asRecord(params?.update);
				if (
					typeof params?.sessionId === "string" &&
					update?.sessionUpdate === "config_option_update" &&
					Array.isArray(update.configOptions)
				) {
					latestConfigOptions.set(params.sessionId, update.configOptions);
				}
				return;
			}
			const request = pending.get(message.id);
			if (!request) return;
			pending.delete(message.id);
			if (message.error)
				request.reject(new Error(JSON.stringify(message.error)));
			else {
				const result = asRecord(message.result);
				if (result) request.resolve(result);
				else request.reject(new Error("Malformed Devin ACP response"));
			}
		} catch {
			/* ACP notifications are not responses. */
		}
	});
	let sequence = 0;
	const call = (method: string, params: unknown) =>
		new Promise<Record<string, unknown>>((resolve, reject) => {
			const id = ++sequence;
			pending.set(id, { resolve, reject });
			child.stdin.write(
				JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
			);
		});
	const timer = setTimeout(() => {
		rejectAll(
			new AgentUnavailable("Devin metadata timed out; no model turn launched"),
		);
		child.kill("SIGTERM");
	}, timeoutMs);
	try {
		const initialized = await call("initialize", {
			protocolVersion: 1,
			clientCapabilities: {},
			clientInfo: { name: "tedix-lane-dispatcher", version: "1" },
		});
		const capabilities = asRecord(initialized.agentCapabilities);
		if (
			asRecord(capabilities?._meta)?.["cognition.ai/persistOnCreate"] !== true
		)
			throw new Error(
				"Devin cannot persist before admission; no model turn launched",
			);
		// Ordinary session/new stays ephemeral until its first prompt and cannot be resumed.
		const session = await call(resume ? "session/load" : "session/new", {
			cwd,
			mcpServers: [],
			...(resume ? { sessionId: resume } : {}),
			_meta: { "cognition.ai/persistOnCreate": true },
		});
		if (resume && session.sessionId === undefined) session.sessionId = resume;
		if (resume && session.sessionId !== resume)
			throw new Error("Devin resumed a different native session");
		if (!isHostSessionId(session.sessionId))
			throw new Error(
				"Devin did not expose a native session, CLI version and resolved model; no model turn launched",
			);
		let modelState = readDevinModelState(session);
		const notifiedOptions = latestConfigOptions.get(session.sessionId);
		if (notifiedOptions) {
			modelState = mergeDevinModelState(
				readDevinModelState({ configOptions: notifiedOptions }),
				modelState,
			);
		}
		if (!resume && requestedModel && modelState.resolved !== requestedModel) {
			let selectionError: string | undefined;
			const target = findMatchingFamilyOption(
				requestedModel,
				modelState.available,
			);
			const setConfig = async (configId: string, value: string) => {
				const updated = await call("session/set_config_option", {
					sessionId: session.sessionId,
					configId,
					value,
				});
				modelState = mergeDevinModelState(
					modelState,
					readDevinModelState(updated),
				);
			};
			try {
				const targetModelOption = target?.modelOption ?? requestedModel;
				if (modelState.configId && modelState.current !== targetModelOption) {
					await setConfig(modelState.configId, targetModelOption);
				}
				if (
					target?.thoughtLevel &&
					modelState.thoughtLevelConfigId &&
					modelState.thoughtLevel !== target.thoughtLevel
				) {
					await setConfig(modelState.thoughtLevelConfigId, target.thoughtLevel);
				}
				if (
					target?.speed &&
					modelState.speedConfigId &&
					modelState.speed !== target.speed
				) {
					await setConfig(modelState.speedConfigId, target.speed);
				}
			} catch (error) {
				selectionError = formatAcpError(error);
			}
			if (modelState.resolved !== requestedModel) {
				const observed = modelState.resolved ?? modelState.current ?? "none";
				const available = formatAvailableModels(modelState.available);
				const access =
					modelState.available.length > 0 &&
					!findMatchingFamilyOption(requestedModel, modelState.available)
						? " — model is not accessible on the signed-in Devin account"
						: "";
				const detail = selectionError
					? `; ACP rejected selection: ${selectionError}`
					: "";
				throw new Error(
					`Devin refused requested model ${requestedModel} (observed ${observed}${available})${access}${detail}; no model turn launched`,
				);
			}
		}
		const nativeModel = modelState.resolved;
		if (
			typeof nativeModel !== "string" ||
			!nativeModel ||
			ALIAS_MODELS.has(nativeModel)
		)
			throw new Error(
				"Devin did not expose a native session, CLI version and resolved model; no model turn launched",
			);
		if (!(await devinSessionIds(cwd, executable)).includes(session.sessionId))
			throw new Error(
				"Devin ACP session is not persisted in this worktree; no model turn launched",
			);
		return {
			thread: { id: session.sessionId, cliVersion: version },
			model: nativeModel,
			modelProvider: "devin",
		};
	} finally {
		clearTimeout(timer);
		lines.close();
		child.stdin.end();
		child.kill("SIGTERM");
		if (child.exitCode === null) await once(child, "close");
		rmSync(configHome, { recursive: true, force: true });
	}
}
