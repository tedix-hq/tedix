import { OS_COPY } from "@/shared/os-copy";
import { normalizeD1Timestamp } from "@/lib/time";

export function officeHasMoreKnocks(
	data: { hasMore?: boolean } | null | undefined,
): boolean {
	return Boolean(data?.hasMore);
}

export function isToday(iso: string | null | undefined, since: string) {
	if (!iso) return false;
	const at = Date.parse(normalizeD1Timestamp(iso));
	return !Number.isNaN(at) && at >= Date.parse(since);
}

export type Lane = "answered" | "you";

/** Where a knock went, in plain words. */
export function knockOutcome(input: {
	urgent: boolean;
	/** An update: triage found it asks nothing of you (metadata.attention fyi). */
	fyi?: boolean;
	open: boolean;
	answeredByYou: boolean;
	draft: { delivery?: string | null; drafter: string } | null;
	/** Whether your answer reached the session that asked. */
	delivery?: { text: string } | null;
}): { lane: Lane; text: string } {
	if (input.answeredByYou && input.delivery)
		return { lane: "you", text: input.delivery.text };
	if (input.urgent)
		return {
			lane: "you",
			text: input.open
				? "Important, brought to you"
				: "Important, you answered",
		};
	if (input.draft?.delivery === "auto")
		return { lane: "answered", text: `Answered by ${input.draft.drafter}` };
	if (input.fyi) return { lane: "answered", text: "Update, nothing needed" };
	if (input.answeredByYou) return { lane: "you", text: "You answered" };
	if (input.draft)
		return {
			lane: "you",
			text: `${input.draft.drafter} wrote a reply for you to check`,
		};
	return {
		lane: "you",
		text: input.open ? "Needs you" : "Closed",
	};
}

/** The stored attention verdict (`metadata.attention.kind`), if any. */
export function attentionOf(metadata: unknown): unknown {
	const attention = (metadata as { attention?: { kind?: unknown } } | null)
		?.attention;
	return attention?.kind;
}

export const NOTEBOOK_SUBJECTS = OS_COPY.notebookSubjects;
export type NotebookSubject = (typeof NOTEBOOK_SUBJECTS)[number];

const SUBJECT_PATTERNS: Array<[NotebookSubject, RegExp]> = [
	[
		"Git",
		/\b(git|commit|push|pull request|branch|rebase|merge|worktree|stash)\b/i,
	],
	["Deploys", /\b(deploy\w*|ship|release|rollout|wrangler|production|prod)\b/i],
	["Work", /\b(work items?|board|claim|lease|ticket|issue|project|backlog)\b/i],
	["Agents", /\b(agents?|tedis?|sub-?agents?|sessions?|delegat\w*|model)\b/i],
];

/** Which notebook subject a lesson reads as; "Answers" when none matches. */
export function lessonSubject(text: string): NotebookSubject {
	return (
		SUBJECT_PATTERNS.find(([, pattern]) => pattern.test(text))?.[0] ?? "Answers"
	);
}

/** "Learned from 3 replies" for a lesson that cites decisions. */
export function learnedFromLine(
	learnedFrom: { replies: number } | null,
): string | null {
	if (!learnedFrom || learnedFrom.replies < 1) return null;
	return `Learned from ${learnedFrom.replies} ${learnedFrom.replies === 1 ? "reply" : "replies"}`;
}

/** Active means something happened in the last 15 minutes. */
export const ACTIVE_WINDOW_MS = 15 * 60_000;

export function isActive(iso: string | null | undefined, now: number) {
	if (!iso) return false;
	const at = Date.parse(normalizeD1Timestamp(iso));
	return !Number.isNaN(at) && now - at <= ACTIVE_WINDOW_MS;
}

/** Knocks per hour over the last 24 hours, oldest first. */
export function knocksPerHour(requestedAt: string[], now: number): number[] {
	const hours = Array.from({ length: 24 }, () => 0);
	for (const iso of requestedAt) {
		const age = now - Date.parse(normalizeD1Timestamp(iso));
		if (Number.isNaN(age) || age < 0 || age >= 24 * 3_600_000) continue;
		hours[23 - Math.floor(age / 3_600_000)]! += 1;
	}
	return hours;
}

export type SeenSession = { harness: string; key: string; at: string };

/**
 * Sessions seen through their captured turns. The status board stays empty
 * when the hooks report under an agent identity, but every finished turn
 * still lands as a decision-capture interaction carrying host and session.
 */
export function sessionsFromKnocks(
	rows: Array<{ request: { requestedAt: string; metadata?: unknown } }>,
): SeenSession[] {
	return rows.flatMap((row) => {
		const meta = row.request.metadata as
			| { host?: unknown; sessionId?: unknown }
			| null
			| undefined;
		return typeof meta?.host === "string" && typeof meta.sessionId === "string"
			? [
					{
						harness: meta.host,
						key: meta.sessionId,
						at: row.request.requestedAt,
					},
				]
			: [];
	});
}

/** A session silent this long has ended, whether or not it said so. */
const SESSION_ENDED_MS = 12 * 3_600_000;

/** Distinct sessions: active within 15 minutes, idle within 12 hours. */
export function sessionActivity(seen: SeenSession[], now: number) {
	const latest = new Map<string, number>();
	for (const entry of seen) {
		const at = Date.parse(normalizeD1Timestamp(entry.at));
		if (Number.isNaN(at)) continue;
		latest.set(entry.key, Math.max(latest.get(entry.key) ?? 0, at));
	}
	let active = 0;
	let idle = 0;
	for (const at of latest.values()) {
		if (now - at <= ACTIVE_WINDOW_MS) active += 1;
		else if (now - at <= SESSION_ENDED_MS) idle += 1;
	}
	return { active, idle };
}
