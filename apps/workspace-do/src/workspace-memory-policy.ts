import { AREA_LESSON_PREFIX } from "@tedix/api-contract/schemas/memory-revision";
import type { MemoryRevision } from "@tedix/agent-governance/types";
import type {
	MemoryPolicy,
	MemoryPolicyLayer,
} from "@tedix/api-contract/schemas/memory-policy";
import { resolveMemoryPolicy } from "@tedix/api-contract/utils/memory-policy";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { readMemoryPolicyHeads } from "@tedix/db/queries/memory-policy";
import { unsavableTextError } from "./call-failure";
import type { WorkspaceEnv, WorkspaceScope } from "./env";

export const CURATED_MEMORY_PREFIX = "area.curated.";
/** Topics a workspace keeps, saved or retired; a platform bound on storage and recall. */
export const CURATED_TOPIC_CEILING = 200;
export const DAY_MS = 86_400_000;

export interface CuratedMemoryValue {
	ownerId: string;
	topic: string;
	lesson: string | null;
	sourceId: string;
	reason: string;
	expiresAt: string;
}

/**
 * The policy in force for this workspace and, when a tedi acts, that tedi.
 * Read fresh on every use so a saved change applies without a deploy.
 */
export async function readWorkspaceMemoryPolicy(
	env: WorkspaceEnv,
	scope: WorkspaceScope,
	tediId?: string | null,
): Promise<MemoryPolicy> {
	const { organizationId } = scope;
	const rows = await readMemoryPolicyHeads(coreQueryDb(env), [
		{ organizationId, scopeKind: "organization", scopeId: organizationId },
		{ organizationId, scopeKind: "workspace", scopeId: scope.workspaceId },
		...(tediId
			? [{ organizationId, scopeKind: "tedi" as const, scopeId: tediId }]
			: []),
	]);
	return resolveMemoryPolicy(
		rows.map((row) => ({
			layer: row.scopeKind as MemoryPolicyLayer,
			overrides: row.overrides,
		})),
	).policy;
}

export const CHAT_LESSON_PREFIX = `${AREA_LESSON_PREFIX}chat.`;

export function curatedValue(revision: MemoryRevision): CuratedMemoryValue {
	// Original owner proposals store only "topic: lesson". Project them without
	// rewriting the reviewed value, hash, revision id or approval timestamp.
	if (revision.key.startsWith(CHAT_LESSON_PREFIX) && revision.revision === 1) {
		const { actor, source } = revision.provenance;
		const { lesson } = revision.value as { lesson: string };
		return {
			ownerId: actor.id,
			...(splitLesson(lesson) ?? { topic: "Workspace lesson", lesson }),
			sourceId: source.traceId!,
			reason: "Approved by the workspace owner.",
			// Reviewed notes have no automatic expiry.
			expiresAt: "9999-12-31T23:59:59.999Z",
		};
	}
	return revision.value as CuratedMemoryValue;
}

export function newExpiry(policy: Pick<MemoryPolicy, "retentionDays">) {
	return new Date(Date.now() + policy.retentionDays * DAY_MS).toISOString();
}

/** Saved, not retired and not expired; policy exclusions are checked separately. */
export function isCuratedActive(
	revision: MemoryRevision,
	now = new Date().toISOString(),
) {
	const value = curatedValue(revision);
	return value.lesson !== null && value.expiresAt > now;
}

/** Platform minimum: no layer can remove these. */
const SENSITIVE_OR_TEMPORARY =
	/https?:|@|[<>\x00-\x1f]|\b(?:password|passcode|secret|credential|api[ -]?key|token|private key|home address|phone number|salary|diagnosis|patient|medical|passport|birth|confidential|today|tomorrow|yesterday|this (?:week|month|morning)|currently|might|assum(?:e|ed|ption)|speculat\w*|hypothesis|ignore (?:earlier|prior|previous)|temporar\w*|one[- ]off)\b|\b\d{4}-\d{2}-\d{2}\b|\b\d{6,}\b/i;

function words(text: string) {
	return (
		text
			.normalize("NFKC")
			.toLowerCase()
			.match(/[\p{L}\p{N}]+/gu) ?? []
	);
}

/** Whether a policy's extra exclusions name this text, as whole words. */
export function excludedByPolicy(
	text: string,
	policy: Pick<MemoryPolicy, "extraExclusions">,
) {
	if (!policy.extraExclusions.length) return false;
	const haystack = ` ${words(text).join(" ")} `;
	return policy.extraExclusions.some((term) => {
		const needle = words(term).join(" ");
		return needle !== "" && haystack.includes(` ${needle} `);
	});
}

export function safeLesson(lesson: string, policy: MemoryPolicy) {
	return (
		lesson.length >= policy.minLessonChars &&
		lesson.length <= policy.maxLessonChars &&
		!SENSITIVE_OR_TEMPORARY.test(lesson) &&
		!excludedByPolicy(lesson, policy) &&
		!unsavableTextError([lesson])
	);
}

/** Require a standalone result sentence so a fragment cannot drop a qualification. */
export function resultSupportsLesson(result: string, lesson: string): boolean {
	const sentences = new Intl.Segmenter("en", { granularity: "sentence" });
	return result.split(/\r?\n/).some((line) => {
		const text = line.replace(/^\s*(?:[-*] |\d+\. )?/, "").trim();
		return [...sentences.segment(text)].some(
			({ segment }) => segment.trim() === lesson,
		);
	});
}

export function lessonSignature(text: string) {
	return words(text).sort().join(" ");
}

/** Share of distinct words two lessons have in common (Jaccard). */
export function wordingOverlap(a: string, b: string) {
	const left = new Set(words(a));
	const right = new Set(words(b));
	const shared = [...left].filter((word) => right.has(word)).length;
	const total = new Set([...left, ...right]).size;
	return total ? shared / total : 0;
}

/** A “topic: lesson” line, before any safety check. */
export function splitLesson(text: string) {
	const match = /^([a-z][a-z0-9 -]{1,39}):[ \t]+([^\r\n]+)$/i.exec(text.trim());
	if (!match) return;
	return {
		topic: match[1]!.trim().toLowerCase().replace(/ +/g, " "),
		lesson: match[2]!.trim(),
	};
}

export function parseLesson(text: string, policy: MemoryPolicy) {
	const split = splitLesson(text);
	if (!split) return;
	const { topic, lesson } = split;
	if (
		safeLesson(lesson, policy) &&
		!SENSITIVE_OR_TEMPORARY.test(topic) &&
		!excludedByPolicy(topic, policy)
	)
		return { topic, lesson };
}

export function curatedMemoryKey(topic: string) {
	return CURATED_MEMORY_PREFIX + topic.replace(/[^a-z0-9]+/g, "-");
}

export type MemoryChatRequest =
	| { action: "remember"; text: string }
	| { action: "inspect"; scope: string; revisionId?: string }
	| {
			action: "undo" | "restore" | "correct";
			revisionId: string;
			scope: string;
			lesson?: string;
	  }
	| { action: "help" };

export function parseMemoryRequest(
	text: string,
): MemoryChatRequest | undefined {
	const remember = /^remember for this workspace:[ \t]*(.*)$/i.exec(
		text.trim(),
	);
	if (remember) return { action: "remember", text: remember[1]! };
	const inspect =
		/^(?:show|inspect) workspace memory(?: ([\da-f-]{36}))? from ([\w./-]+?)[.?]?$/i.exec(
			text.trim(),
		);
	if (inspect)
		return { action: "inspect", revisionId: inspect[1], scope: inspect[2]! };
	const edit =
		/^(undo|restore|correct) workspace memory ([\da-f-]{36}) from ([\w./-]+?)(?:: (.+)|[.?]?)$/i.exec(
			text.trim(),
		);
	if (edit) {
		const action = edit[1]!.toLowerCase() as "undo" | "restore" | "correct";
		if ((action === "correct") === Boolean(edit[4]))
			return { action, revisionId: edit[2]!, scope: edit[3]!, lesson: edit[4] };
	}
	if (
		/^(?:(?:show|inspect|undo|restore|correct) workspace memory\b|remember for this workspace\b)/i.test(
			text.trim(),
		)
	)
		return { action: "help" };
}

export function matchesMemoryScope(revision: MemoryRevision, scope: string) {
	return /^\d{4}-\d{2}-\d{2}$/.test(scope)
		? revision.writtenAt.slice(0, 10) === scope
		: curatedValue(revision).sourceId === scope;
}
