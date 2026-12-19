import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { asciiJson } from "./agent-status-report";
import { type TriageResult } from "./agent-status-text";
import {
	claim,
	deliveredPath,
	type DeliveryVia,
	rememberDelivered,
	stateDir,
} from "./decision-capture-state";
import { PROFILE, UUID } from "./hook-identifiers";
import { type HookDeps, insideRoot } from "./hook-io";
import { type JsonObject, isObject } from "./hook-json";

export interface Binding extends JsonObject {
	command: string[];
	user: string;
}

export async function bindingFor(
	deps: HookDeps,
	session: string,
	onOptedIn?: (optedIn: JsonObject) => void,
): Promise<Binding | undefined> {
	const binding = await deps.read(
		[
			"setup",
			"agents",
			"context",
			"show",
			"--json",
			"--allow-default",
			"--session",
			session,
		],
		5000,
	);
	if (binding.status !== "bound" || binding.decisionCapture !== true)
		return undefined;
	// The same local opt-in `captureOwnsStop` reads, before any check that may fail.
	onOptedIn?.(binding);
	if (binding.contextSessionId && binding.contextSessionId !== session)
		throw new Error("resolved chat mismatch");
	if (
		!PROFILE.test(String(binding.workspace ?? "")) ||
		!UUID.test(String(binding.projectId ?? ""))
	)
		throw new Error("invalid profile or project");
	if (
		binding.workItemId !== undefined &&
		binding.workItemId !== null &&
		!UUID.test(String(binding.workItemId))
	)
		throw new Error("invalid Work identifier");
	if (
		binding.contextSource !== "default" &&
		!insideRoot(binding.root, deps.cwd)
	)
		throw new Error("wrong checkout");
	const command = ["-w", binding.workspace];
	if (binding.organization)
		command.push("--organization", binding.organization);
	const auth = await deps.read(
		["-w", binding.workspace, "auth", "status", "--json"],
		5000,
	);
	const login = isObject(auth.storedLogin) ? auth.storedLogin : {};
	if (auth.wouldUse !== "stored-login" || auth.mcpUrl !== binding.mcpUrl)
		throw new Error("decision capture requires the bound stored login");
	const selected = login.accessToken?.selectedOrganizations ?? [];
	if (
		binding.organization &&
		!(
			Array.isArray(selected) &&
			(selected.includes(binding.organization) || binding.scopeRoutingHint)
		)
	)
		throw new Error("organization no longer selected");
	const user = login.loginId;
	if (typeof user !== "string" || !user || user.length > 300)
		throw new Error("missing signed-in user");
	return { ...binding, command, user };
}

/**
 * Model-backed agent tools go through Code Mode: one `tedix code` call takes
 * ~2 s, while the native `work agent-*` verbs measured 14-20 s or hit the
 * gateway rate limit, so every triage missed its 4 s budget and no turn was
 * drafted. The source, which carries redacted turn text, goes over stdin.
 */
const AGENT_CODE_CALLABLES: Record<string, string> = {
	"agent-turn-triage": "tedis.triage_agent_turn",
	"agent-reply-label": "tedis.label_agent_reply",
	"agent-reply-draft-request": "tedis.request_agent_reply_draft",
};

/**
 * Call a Work tool through Code Mode. The native `work interaction-*` verbs
 * measured 5-14 s against hook budgets of 3-15 s, while the same tool through
 * `tedix code` takes about 2 s. `completionEvidence` is dropped so the strict
 * result schemas still parse.
 */
export function workTool(
	deps: Pick<HookDeps, "read">,
	binding: Binding,
	tool: string,
	input: JsonObject,
	timeoutMs: number,
): Promise<JsonObject> {
	return deps
		.read(
			[
				...binding.command,
				"code",
				`async () => await work.${tool}(${asciiJson(input)})`,
			],
			timeoutMs,
		)
		.then(({ completionEvidence: _evidence, ...result }) => result);
}

/** The tool and input of a recorded `workTool` read; the inverse of its args. */
export function workToolCall(
	args: string[],
): { name: string; input: JsonObject } | undefined {
	if (args.at(-2) !== "code") return undefined;
	const match = /^async \(\) => await work\.([a-z_]+)\(([\s\S]*)\)$/.exec(
		args.at(-1) ?? "",
	);
	return match ? { name: match[1]!, input: JSON.parse(match[2]!) } : undefined;
}

export async function call(
	deps: HookDeps,
	binding: Binding,
	verb: string,
	payload: JsonObject,
	pathId?: string,
	timeoutMs?: number,
): Promise<JsonObject> {
	const callable = AGENT_CODE_CALLABLES[verb];
	if (callable) {
		let codeTimer: ReturnType<typeof setTimeout> | undefined;
		const budget = timeoutMs ?? 15000;
		try {
			return await Promise.race([
				deps.read(
					[...binding.command, "code"],
					budget,
					`async () => await ${callable}(${asciiJson(payload)})`,
				),
				new Promise<never>((_, reject) => {
					codeTimer = setTimeout(
						() => reject(new Error("Agent tool call timed out")),
						budget,
					);
				}),
			]);
		} finally {
			clearTimeout(codeTimer);
		}
	}
	const directory = mkdtempSync(join(stateDir(deps.env), "tedix-decision-"));
	const file = join(directory, "input.json");
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		writeFileSync(file, JSON.stringify(payload), { mode: 0o600, flag: "wx" });
		const read = deps.read(
			[
				...binding.command,
				"work",
				verb,
				...(pathId ? [pathId] : []),
				"--input",
				`@${file}`,
				"--json",
			],
			timeoutMs ?? 15000,
		);
		if (timeoutMs === undefined) return await read;
		return await Promise.race([
			read,
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error("Native agent call timed out")),
					timeoutMs,
				);
			}),
		]);
	} finally {
		clearTimeout(timer);
		rmSync(directory, { recursive: true, force: true });
	}
}

const finite = (value: unknown): value is number =>
	typeof value === "number" && Number.isFinite(value);

/** Validate and bound a triage result; anything unexpected is unavailable. */
export function triageOf(value: unknown, latencyMs: number): TriageResult {
	const unavailable: TriageResult = {
		status: "unavailable",
		urgency: "later",
		labels: {},
		urgentLabels: [],
		model: "",
		policyVersion: 0,
		latencyMs,
	};
	if (
		!isObject(value) ||
		value.status !== "ok" ||
		!["now", "later"].includes(value.urgency) ||
		!isObject(value.labels) ||
		!Array.isArray(value.urgentLabels) ||
		typeof value.model !== "string" ||
		!finite(value.policyVersion)
	)
		return unavailable;
	const labels = Object.entries(value.labels).filter(
		([key, score]) => key.length <= 100 && finite(score),
	);
	const urgentLabels = value.urgentLabels.filter(
		(label: unknown): label is string =>
			typeof label === "string" && label.length <= 100,
	);
	if (labels.length > 64 || urgentLabels.length > 64) return unavailable;
	return {
		status: "ok",
		urgency: value.urgency,
		...(value.attentionKind === "fyi" || value.attentionKind === "needs_you"
			? { attentionKind: value.attentionKind }
			: {}),
		labels: Object.fromEntries(labels),
		urgentLabels,
		model: value.model.slice(0, 200),
		policyVersion: value.policyVersion,
		latencyMs: finite(value.latencyMs) ? value.latencyMs : latencyMs,
	};
}

export async function triageTurn(
	deps: HookDeps,
	binding: Binding,
	text: string,
	timeoutMs: number,
): Promise<TriageResult> {
	const started = Date.now();
	let value: unknown;
	try {
		value = await call(
			deps,
			binding,
			"agent-turn-triage",
			{ text },
			undefined,
			timeoutMs,
		);
	} catch {
		// Unavailable triage keeps this turn off the human inbox.
	}
	return triageOf(value, Date.now() - started);
}

/** The Clef label for a reply, or undefined on any failure. */
export async function labelReply(
	deps: HookDeps,
	binding: Binding,
	turnText: string,
	replyText: string,
	timeoutMs: number,
): Promise<{ label: string; p: number } | undefined> {
	try {
		const value = await call(
			deps,
			binding,
			"agent-reply-label",
			{ turnText, replyText },
			undefined,
			timeoutMs,
		);
		if (
			value.status === "ok" &&
			typeof value.label === "string" &&
			value.label &&
			value.label.length <= 100 &&
			finite(value.p) &&
			value.p >= 0 &&
			value.p <= 1
		)
			return { label: value.label, p: value.p };
	} catch {
		// Silent: the regex reply class still travels.
	}
	return undefined;
}

/** `git@host:owner/repo.git` or `https://host/owner/repo` → `repo`; else the checkout folder. */
export function repositoryName(origin: unknown, root: unknown): string {
	const fromOrigin =
		typeof origin === "string"
			? /([^/:]+?)(?:\.git)?\/*$/.exec(origin.trim())?.[1]
			: undefined;
	return (fromOrigin || basename(String(root))).slice(0, 80);
}

/** Record answers as delivered (or acknowledged); false on any failure. */
export async function ackAnswers(
	deps: Pick<HookDeps, "read">,
	binding: Binding,
	responseIds: string[],
	via: DeliveryVia,
	timeoutMs: number,
	extra: {
		acknowledged?: boolean;
		handoffTo?: string;
		handoffRef?: string;
	} = {},
): Promise<boolean> {
	const ids = responseIds.filter((id) => UUID.test(id)).slice(0, 50);
	if (!ids.length) return true;
	try {
		const value = await workTool(
			deps,
			binding,
			"ack_work_interaction_delivery",
			{ responseIds: ids, via, ...extra },
			timeoutMs,
		);
		return isObject(value) && Array.isArray(value.data);
	} catch {
		return false;
	}
}

/**
 * Record that an auto draft reached this session: the server answers the
 * question in the drafting tedi's name (it leaves the user's inbox) and keeps
 * the delivery. Idempotent per draft on the server; false on any failure.
 */
export async function recordDraftDelivered(
	deps: Pick<HookDeps, "read">,
	binding: Binding,
	requestId: string,
	draftId: string,
	via: Exclude<DeliveryVia, "handoff">,
	timeoutMs: number,
): Promise<boolean> {
	if (!UUID.test(requestId) || !UUID.test(draftId)) return false;
	try {
		const value = await workTool(
			deps,
			binding,
			"record_reply_draft_delivery",
			{ requestId, draftId, via },
			timeoutMs,
		);
		return isObject(value) && isObject(value.response);
	} catch {
		return false;
	}
}

/**
 * At a turn end: the session ran a turn on the answers it was handed, so
 * record them acknowledged. Kept for the next turn end when the call fails.
 */
export async function acknowledgeDelivered(
	deps: Pick<HookDeps, "read">,
	binding: Binding,
	state: string,
	timeoutMs: number,
): Promise<void> {
	const pending = claim(deliveredPath(state));
	if (!pending || !Array.isArray(pending.responseIds)) return;
	const ids = pending.responseIds.filter(
		(id: unknown): id is string => typeof id === "string",
	);
	const via =
		typeof pending.via === "string" ? (pending.via as DeliveryVia) : "hook";
	if (
		!(await ackAnswers(deps, binding, ids, via, timeoutMs, {
			acknowledged: true,
		}))
	)
		rememberDelivered(state, ids, via);
}
