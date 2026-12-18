import type { MemoryRevision } from "@tedix/agent-governance/types";
import { unsavableTextError } from "./call-failure";

export const CURATED_MEMORY_PREFIX = "area.curated.";
export const CURATED_MEMORY_LIMIT = 40;
export const MEMORY_DIGEST_DAYS = 7;
export const DAY_MS = 86_400_000;
const LESSON_LIFETIME_DAYS = 90;

export interface CuratedMemoryValue {
	ownerId: string;
	topic: string;
	lesson: string | null;
	sourceId: string;
	reason: string;
	expiresAt: string;
}

export function curatedValue(revision: MemoryRevision): CuratedMemoryValue {
	return revision.value as CuratedMemoryValue;
}

export function newExpiry() {
	return new Date(Date.now() + LESSON_LIFETIME_DAYS * DAY_MS).toISOString();
}

export function isCuratedActive(
	revision: MemoryRevision,
	now = new Date().toISOString(),
) {
	const value = curatedValue(revision);
	return value.lesson !== null && value.expiresAt > now;
}

const SENSITIVE_OR_TEMPORARY =
	/https?:|@|[<>\x00-\x1f]|\b(?:password|passcode|secret|credential|api[ -]?key|token|private key|home address|phone number|salary|diagnosis|patient|medical|passport|birth|confidential|today|tomorrow|yesterday|this (?:week|month|morning)|currently|might|assum(?:e|ed|ption)|speculat\w*|hypothesis|ignore (?:earlier|prior|previous)|temporar\w*|one[- ]off)\b|\b\d{4}-\d{2}-\d{2}\b|\b\d{6,}\b/i;

export function safeLesson(lesson: string) {
	return (
		lesson.length >= 8 &&
		lesson.length <= 280 &&
		!SENSITIVE_OR_TEMPORARY.test(lesson) &&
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
	return (
		text
			.normalize("NFKC")
			.toLowerCase()
			.match(/[\p{L}\p{N}]+/gu)
			?.sort()
			.join(" ") ?? ""
	);
}

export function parseLesson(text: string) {
	const match = /^([a-z][a-z0-9 -]{1,39}):[ \t]+([^\r\n]+)$/i.exec(text.trim());
	if (!match) return;
	const topic = match[1]!.trim().toLowerCase().replace(/ +/g, " ");
	const lesson = match[2]!.trim();
	if (safeLesson(lesson) && !SENSITIVE_OR_TEMPORARY.test(topic))
		return { topic, lesson };
}

export function curatedMemoryKey(topic: string) {
	return CURATED_MEMORY_PREFIX + topic.replace(/[^a-z0-9]+/g, "-");
}

export type MemoryChatRequest =
	| { action: "remember"; text: string }
	| { action: "inspect"; scope: string }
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
		/^(?:show|inspect) workspace memory from ([\w./-]+)[.?]?$/i.exec(
			text.trim(),
		);
	if (inspect) return { action: "inspect", scope: inspect[1]! };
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
