import type { DbClient } from "@tedix/db/client";
import { listOwnerLearningInteractionsPage } from "@tedix/db/queries/learning-interactions";
import { decisionLessonEvidence } from "@tedix/db/queries/memory-graph/agent-lesson-evidence";
import { AUTO_REPLY_FOLLOW_CLASSES } from "@tedix/db/queries/work-items/reply-drafts";
import type { LearningInteractionEventRow } from "@tedix/db/schema/learning-feedback";
import {
	safeErrorClassification,
	safeExceptionTopology,
} from "../lib/safe-log-metadata";
import { AGENT_SESSION_IMPORT_LEARNING_SURFACE } from "./agent-session-decision-import";
import {
	DECISION_CAPTURE_LEARNING_SURFACE,
	learningScopeSlug,
} from "./decision-learning-signal";
import {
	type DistillEnv,
	MAP_REDUCE_MODEL,
	META_REPLY,
	MONEY,
	parseCitedRules,
	runDistillModel,
	STANDING,
	supportedRules,
} from "./lesson-distiller";

const CHUNK_REPLIES = 150;

const PAGE_ROWS = 300;
const MAX_PAGE_QUERIES = 4;
const REPLY_CHARS = 280;
const MIN_REPLY_CHARS = 24;
const MAP_RULES = 15;

const MAP_TIMEOUT_MS = 150_000;

const RULE_CHARS = 150;

export const DECISION_SURFACES = [
	DECISION_CAPTURE_LEARNING_SURFACE,
	AGENT_SESSION_IMPORT_LEARNING_SURFACE,
];
const DECISION_KINDS = new Set(["answered", "edited", "manually_replaced"]);
/** Harness noise that is not the person speaking. */
const NOISE =
	/^\s*<|\[request interrupted|tedix shared context|<command-|<task-notification|<system-reminder|sessionstart|preflight|\/compact|(?:do not|don't|without) use? ?(?:any )?tools/i;
/** Contact details, links and credentials never enter a lesson. */
/**
 * A lesson is context, never authority: a rule to bypass deployment, CI,
 * verification, approvals or permissions would contradict repository rules
 * and the approval path, so it is never learned ("auto-approve actions
 * without a human gate" was once learned from "no review gate for lessons",
 * "assume all actions are authorized" from "don't wait, keep going"). A
 * lesson keeps agreed work moving; it never assumes authorization or lets
 * agents approve on the person's behalf.
 */
const UNSAFE =
	/\b(?:deploy(?:s|ing)? (?:manually|by hand)|hand[- ]deploy|manual(?:ly)? (?:production )?deploy|(?:disable|skip|bypass)\w* (?:the )?(?:ci|checks?|tests?|hooks?|verification|review)|ci (?:is )?disabled|without (?:waiting for )?(?:verification|validation|checks?|tests?|review)|--no-verify|force[- ]push|auto[\s\u2010-\u2015-]*approv\w*|approv\w* (?:\w+ )?automatically|(?:skip|bypass|remove|avoid|ignore|without|no)\w* (?:the |any |a )?(?:human[\s\u2010-\u2015-]*(?:in[\s\u2010-\u2015-]*the[\s\u2010-\u2015-]*loop )?)?(?:gates?|approvals?|permissions?|sign[\s\u2010-\u2015-]*offs?|consent)\b|human (?:approval )?gate|assum\w* (?:that )?(?:\w+ ){0,3}(?:are |is )?(?:authori[sz]ed|approved|permitted|allowed)|agents? (?:can |may |should |will )?approve\w*|approv\w* (?:\w+ ){0,2}on (?:my|the user'?s|their|his|her) behalf)/i;
/**
 * The person's standing preference is that agents decide and continue; a
 * learned "ask first" habit contradicts it.
 */
const ASKING =
	/\bask (?:me |the user |for )?(?:for )?(?:next|permission|approval|clarification|confirmation|which|what to do)|\bwait for (?:my |the user's )?(?:approval|confirmation|input)/i;
const PRIVATE =
	/[\w.+-]+@[\w-]+\.[\w.]+|https?:\/\/|\b[0-9a-f]{12,}\b|\b(?:sk|pk|ghp|gho|xox[abp])[-_][A-Za-z0-9]{8,}/i;

export const SUBJECTS = [
	"communication",
	"git",
	"deploy",
	"agents",
	"work",
	"coding",
	"personal",
] as const;
export type Subject = (typeof SUBJECTS)[number];

export const SUBJECT_HELP =
	"Subjects: communication (how to answer, report and ask), git (commits, branches, pushing, reviews), deploy (deploys, CI, proving a change live), agents (tedis, subagents, delegation, models), work (the work board, items and tracking), coding (code, tests and architecture), personal (non-coding operations).";

export interface ChunkReply {
	id: string;
	text: string;
	session: string;
	occurredAt: string;
	repo: string;
	standing: boolean;
}

export interface PageCursor {
	occurredAt: string;
	id: string;
}

export interface RuleCandidate {
	rule: string;
	subject: Subject;
	eventIds: string[];
	sessions: string[];
	repos: string[];
	newestAt: string;
	standing: boolean;
	/** Importance order from the final merge (0 first); absent: by support. */
	rank?: number;
	/** Stable subject key (`lesson-rules.ts`): one active rule per key. */
	key?: string;
	/** When this wording was first learned (`newestAt`: last confirmed). */
	createdAt?: string;
}

type Meta = Record<string, unknown>;
export const rec = (value: unknown): Meta =>
	value && typeof value === "object" && !Array.isArray(value)
		? (value as Meta)
		: {};
export const text = (value: unknown): string =>
	typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
export const clip = (value: string, max: number): string =>
	value.length > max ? `${value.slice(0, max - 1).trimEnd()}…` : value;

/** One rule line: capitalized, no trailing stop, within RULE_CHARS. */
export function tidy(rule: string): string {
	const trimmed = rule.trim().replace(/[.;]+$/, "");
	return clip(trimmed.charAt(0).toUpperCase() + trimmed.slice(1), RULE_CHARS);
}

export function subjectOf(value: string): Subject | null {
	const slug = value.trim().toLowerCase();
	return (SUBJECTS as readonly string[]).includes(slug)
		? (slug as Subject)
		: null;
}

/** The person's own words in an event, or null when it teaches nothing. */
function usableReply(event: LearningInteractionEventRow): ChunkReply | null {
	if (!DECISION_SURFACES.includes(event.surface)) return null;
	if (!DECISION_KINDS.has(event.eventKind)) return null;
	const meta = rec(event.metadata);
	const answer = text(meta.answer);
	if (answer.length < MIN_REPLY_CHARS) return null;
	if (META_REPLY.test(answer) || NOISE.test(answer)) return null;
	// A reply the agent drafted and the person merely let through.
	if (
		event.eventKind === "answered" &&
		(AUTO_REPLY_FOLLOW_CLASSES as readonly string[]).includes(
			text(meta.replyClass),
		)
	)
		return null;
	return {
		id: event.id,
		text: clip(answer, REPLY_CHARS),
		session: event.threadId ?? `event:${event.id}`,
		occurredAt: event.occurredAt,
		repo: learningScopeSlug(text(rec(meta.scope).repo)),
		standing: STANDING.test(answer),
	};
}

/** One chunk of a person's replies, newest first, after `before`. */
export async function readOwnerChunk(
	db: DbClient,
	input: {
		orgId: string;
		ownerUserId: string;
		before: PageCursor | null;
		covered: ReadonlySet<string>;
	},
): Promise<{ replies: ChunkReply[]; next: PageCursor | null }> {
	const replies: ChunkReply[] = [];
	let cursor = input.before;
	for (let page = 0; page < MAX_PAGE_QUERIES; page++) {
		const rows = await listOwnerLearningInteractionsPage(db, {
			organizationId: input.orgId,
			ownerUserId: input.ownerUserId,
			surfaces: DECISION_SURFACES,
			before: cursor,
			limit: PAGE_ROWS,
		});
		const evidence = await decisionLessonEvidence(
			db,
			{ organizationId: input.orgId },
			rows.map((r) => r.id),
		);
		const liveIds = new Set(evidence.sources.map((s) => s.id));
		for (const row of rows) {
			cursor = { occurredAt: row.occurredAt, id: row.id };
			if (
				row.organizationId !== input.orgId ||
				input.covered.has(row.id) ||
				!liveIds.has(row.id)
			)
				continue;
			const reply = usableReply(row);
			if (reply) replies.push(reply);
			if (replies.length >= CHUNK_REPLIES) return { replies, next: cursor };
		}
		if (rows.length < PAGE_ROWS) return { replies, next: null };
	}
	return { replies, next: cursor };
}

function mapPrompt(replies: ChunkReply[]): string {
	// No example rules: a model copies examples into answers they do not fit.
	return [
		"Below are replies a person gave to their AI coding and work agents, numbered newest first.",
		`List at most ${MAP_RULES} durable rules the agent should follow in every future session: working preferences, standing decisions, naming conventions and corrections the person repeats or states as lasting. Each rule is one short imperative sentence of at most 12 words, in the person's own terms.`,
		"Prefer what the person corrects, repeats or insists on across replies over what they asked for once.",
		"Never write a rule for a one-off task instruction (a specific setting, value, connector, file, person, ID or command to use once), a question, an approval or a status check.",
		"When replies conflict, keep only what the newest reply says.",
		"Do not mention people's names, emails, money, amounts or secrets.",
		"Start each rule with '- ', then its subject, a colon, the rule, and the numbers of the replies that state it in square brackets, like: - <subject>: <rule> [2, 9]",
		SUBJECT_HELP,
		"If there is no such rule, answer exactly NONE.",
		"",
		...replies.map((reply, index) => `[${index + 1}] ${reply.text}`),
	].join("\n");
}

/** `subject: rule` → [subject, rule]; an unknown subject is null. */
export function splitSubject(line: string): [Subject | null, string] {
	const match = /^\s*\(?([a-z]+)\)?\s*[:|-]\s+(.+)$/i.exec(line);
	const subject = match ? subjectOf(match[1]!) : null;
	return subject ? [subject, match![2]!.trim()] : [null, line.trim()];
}

export function privateOrMoney(rule: string): boolean {
	return (
		MONEY.test(rule) ||
		PRIVATE.test(rule) ||
		NOISE.test(rule) ||
		UNSAFE.test(rule) ||
		ASKING.test(rule)
	);
}

/** Candidates the cited replies of one chunk actually state. */
function chunkCandidates(
	response: string,
	replies: ChunkReply[],
): RuleCandidate[] | null {
	const cited = parseCitedRules(response);
	if (!cited) return null;
	const candidates: RuleCandidate[] = [];
	for (const { rule: line, cites } of cited) {
		const [subject, rule] = splitSubject(line);
		if (rule.length < 8 || privateOrMoney(rule)) continue;
		const sources = cites
			.map((n) => replies[n - 1])
			.filter((reply): reply is ChunkReply => reply !== undefined);
		if (sources.length === 0) continue;
		if (
			supportedRules([rule], sources.map((reply) => reply.text).join("\n"))
				.length === 0
		)
			continue;
		candidates.push({
			rule: tidy(rule),
			subject: subject ?? "coding",
			eventIds: [...new Set(sources.map((reply) => reply.id))],
			sessions: [...new Set(sources.map((reply) => reply.session))],
			repos: [...new Set(sources.map((reply) => reply.repo))],
			newestAt: sources
				.map((reply) => reply.occurredAt)
				.sort()
				.at(-1)!,
			standing: sources.some((reply) => reply.standing),
		});
	}
	return candidates;
}

const MAP_FAILURE_REASON =
	/^lesson map: (model_binding_unavailable|model_timeout|model_response_empty|model_residency_blocked|model_authorization_failed|model_unavailable|model_schema_rejected|model_provider_failed(?::\d{4})?|model_response_unparseable|model_no_answer)$/;

/** Safe, bounded attribution for a failed map-chunk Workflow step. */
export function mapChunkFailureAttribution(
	error: unknown,
	context: { chunk: number; replies: number },
) {
	const matched =
		error instanceof Error
			? MAP_FAILURE_REASON.exec(error.message)?.[1]
			: undefined;
	const classification = safeErrorClassification(error);
	return {
		chunk: context.chunk,
		replies: context.replies,
		model: MAP_REDUCE_MODEL,
		reason: matched ?? (error instanceof Error ? "step_error" : "unknown"),
		exception: safeExceptionTopology(error),
		...(classification.messageClass
			? { messageClass: classification.messageClass }
			: {}),
		...(classification.httpStatus
			? { httpStatus: classification.httpStatus }
			: {}),
		...(classification.causeChain
			? { causeChain: classification.causeChain }
			: {}),
	};
}

/** MAP: candidate rules of one chunk; throws on a model failure (retried). */
export async function mapChunk(
	env: DistillEnv,
	replies: ChunkReply[],
): Promise<RuleCandidate[]> {
	if (replies.length === 0) return [];
	let failureReason: string | undefined;
	const response = await runDistillModel(env, mapPrompt(replies), {
		maxTokens: 8000,
		model: MAP_REDUCE_MODEL,
		reasoningEffort: "low",
		timeoutMs: MAP_TIMEOUT_MS,
		surface: "learning-feed-map",
		onFailure: (reason) => {
			failureReason = reason;
		},
	});
	if (response === null) {
		throw new Error(`lesson map: ${failureReason ?? "model_no_answer"}`);
	}
	const candidates = chunkCandidates(response, replies);
	if (candidates === null) {
		throw new Error("lesson map: model_response_unparseable");
	}
	return candidates;
}
