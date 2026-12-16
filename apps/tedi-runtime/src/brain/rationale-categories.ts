import type { Observation } from "@tedix/context-core/types";
import { sha256Hex16 } from "./hash.js";

// ── Category selection ──────────────────────────────────────────────────────

const CATEGORY_PATTERNS: ReadonlyArray<{
	category: string;
	match: (text: string) => boolean;
}> = [
	{
		category: "skill_creation",
		match: (t) =>
			/\b(skill|muscle\s*memory|register|crystalliz)/i.test(t) &&
			/\b(create|add|new|register|crystalliz|record)/i.test(t),
	},
	{
		category: "skill_update",
		match: (t) =>
			/\b(skill|muscle\s*memory)/i.test(t) &&
			/\b(update|improve|refine|edit|fix|tighten)/i.test(t),
	},
	{
		category: "deployment",
		match: (t) =>
			!/\b(?:do\s+not|don'?t|without\s+(?:separate\s+)?approval|read[-\s]*only|no\s+public\s+change|no\s+publish(?:ing)?)\b.{0,120}\b(?:deploy|ship|push\s+to\s+main|release|publish|rollout|workflow_dispatch|gh\s+workflow|wrangler\s+deploy)\b/i.test(
				t,
			) &&
			/\b(deploy|ship|push\s+to\s+main|release|publish|rollout|workflow_dispatch|gh\s+workflow|wrangler\s+deploy)\b/i.test(
				t,
			),
	},
	{
		category: "content",
		match: (t) =>
			/\b(blog|article|post|aeo|seo|emdash|cms|content\s+(source|gap|operations))\b/i.test(
				t,
			),
	},
	{
		category: "communication",
		match: (t) =>
			/\b(discord|telegram|whatsapp|slack|email|notify|message_send|run_tedi_turn)\b/i.test(
				t,
			),
	},
	{
		category: "recovery",
		match: (t) =>
			/\b(error|failed|failure|500|404|broken|crash|exit|panic|wedge|stuck|fix(ed)?|workaround|recover|rollback)\b/i.test(
				t,
			),
	},
	{
		category: "health_check",
		match: (t) =>
			/\b(health|healthy|uptime|alive|responsive|heartbeat|liveness|readiness|status\s+check)\b/i.test(
				t,
			),
	},
	{
		category: "config_change",
		match: (t) =>
			/\b(config|configuration|setting|policy|preference|secret|env\s*var|wrangler\.jsonc)\b/i.test(
				t,
			),
	},
	{
		category: "optimization",
		match: (t) =>
			/\b(optim|faster|slower|reduce|cache|index|throughput|latency|compress|dedup|prune|consolidate|compound)\b/i.test(
				t,
			),
	},
];

const OBS_TYPE_FALLBACK: Record<string, string> = {
	error: "recovery",
	preference: "config_change",
	pattern: "optimization",
};

export function pickRationaleCategory(obs: {
	type: string;
	content: string;
	details?: string[];
}): string {
	const text = [obs.content, ...(obs.details ?? [])].join(" ").slice(0, 2000);
	for (const { category, match } of CATEGORY_PATTERNS) {
		if (match(text)) return category;
	}
	return OBS_TYPE_FALLBACK[obs.type] ?? "custom";
}

/**
 * PERSISTED framing: keys `OpenRecord.actionHash` in the rationale state
 * store and the platform `turn-episode:` idempotency keys. Do not change.
 */
export function actionHash(text: string): string {
	return sha256Hex16(text.toLowerCase().trim());
}

export function isRationaleLifecycleObservation(obs: Observation): boolean {
	const text = [obs.content, ...obs.details].join(" ").slice(0, 2000);
	if (!/(?:^|[^a-z0-9])rationale[-_\s]*records?\b/i.test(text)) return false;
	return /\b(complete(?:d)?|create(?:d)?|delete(?:d)?|list(?:ed)?|mutation|payload|returned|tedix\.(?:create|complete|delete|list)_rationale_records?)\b/i.test(
		text,
	);
}

export function isReadOnlyGuardrailObservation(obs: Observation): boolean {
	const text = [obs.content, ...obs.details].join(" ").slice(0, 2000);
	return (
		/\b(?:next\s+safe\s+action|safe\s+next\s+action|read[-\s]*only|separate\s+approval)\b/i.test(
			text,
		) &&
		/\b(?:do\s+not|don'?t|without\s+(?:separate\s+)?approval|no\s+public\s+change|no\s+publish(?:ing)?|do\s+not\s+publish|do\s+not\s+mutate)\b/i.test(
			text,
		)
	);
}

/** Order-preserving de-dupe of rationale-record ids. */
export function dedupeIds(ids: string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const id of ids) {
		if (!id || seen.has(id)) continue;
		seen.add(id);
		out.push(id);
	}
	return out;
}
