import { basename } from "node:path";
import { asciiJson } from "./agent-status-report";
import type { TriageResult } from "./agent-status-text";
import type { HookDeps } from "./hook-io";
import { type JsonObject, isObject } from "./hook-json";

export interface Binding extends JsonObject {
	command: string[];
	user: string;
}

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

export const finite = (value: unknown): value is number =>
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

/** `git@host:owner/repo.git` or `https://host/owner/repo` → `repo`; else the checkout folder. */
export function repositoryName(origin: unknown, root: unknown): string {
	const fromOrigin =
		typeof origin === "string"
			? /([^/:]+?)(?:\.git)?\/*$/.exec(origin.trim())?.[1]
			: undefined;
	return (fromOrigin || basename(String(root))).slice(0, 80);
}
