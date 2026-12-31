import {
	AREA_LESSON_PREFIX,
	type WorkspaceChatMemoryReceipt,
} from "@tedix/api-contract/schemas/memory-revision";
import type { MemoryPolicy } from "@tedix/api-contract/schemas/memory-policy";
import type {
	MemoryProvenance,
	MemoryRevision,
} from "@tedix/agent-governance/types";
import { getRecordedWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-reads";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { memberAgentDefaults } from "./member-agent-defaults";
import type { AgentRunRef, WorkspaceEnv, WorkspaceScope } from "./env";
import type { SqlMemoryAdapter } from "./memory-adapter";
import {
	formatLessonRevision,
	hasDuplicateLesson,
	type Lesson,
	provenance,
} from "./workspace-memory-lessons";
import {
	CURATED_TOPIC_CEILING,
	type CuratedMemoryValue,
	type MemoryChatRequest,
	curatedMemoryKey,
	curatedValue,
	DAY_MS,
	excludedByPolicy,
	isCuratedActive,
	lessonSignature,
	matchesMemoryScope,
	newExpiry,
	parseLesson,
	readWorkspaceMemoryPolicy,
	resultSupportsLesson,
	safeLesson,
	splitLesson,
} from "./workspace-memory-policy";

type OwnerCheck = (scope: WorkspaceScope, userId: string) => Promise<boolean>;

const HELP = [
	"To save a durable decision, say `Remember for this workspace: Topic: Decision`.",
	"To see changes, say `Show workspace memory from YYYY-MM-DD` (UTC) or use a source ID from Brief.",
	"To change a specific revision, say `Undo workspace memory REVISION from SOURCE`, `Restore workspace memory REVISION from SOURCE`, or `Correct workspace memory REVISION from SOURCE: New decision`. The source can also be the revision’s UTC date.",
].join("\n\n");

function memoryReply(
	text: string,
	memoryReceipt: WorkspaceChatMemoryReceipt = { status: "no_change" },
) {
	return { text, memoryReceipt };
}

function revisionReply(text: string, revision: MemoryRevision) {
	const { lesson, sourceId } = curatedValue(revision);
	return memoryReply(text, {
		status: lesson === null ? "retired" : "saved",
		revisionId: revision.revisionId,
		sourceId,
	});
}

export function createWorkspaceMemoryCuration(
	memory: SqlMemoryAdapter,
	env: WorkspaceEnv,
	onlyOpenableBy: OwnerCheck,
) {
	function duplicates(
		ownerId: string,
		key: string,
		candidate: Lesson,
		policy: MemoryPolicy,
	) {
		const curated = memory
			.curatedHeads()
			.filter((head) => curatedValue(head).ownerId === ownerId);
		return hasDuplicateLesson(
			[...curated, ...memory.recentReviewedLessons()],
			key,
			candidate,
			policy.dedupStrategy,
		);
	}

	/** The owner's lesson this candidate repeats, when policy lets it be renewed now. */
	function renewable(
		ownerId: string,
		key: string,
		candidate: Lesson,
		policy: MemoryPolicy,
	) {
		if (!policy.consolidationDays) return;
		const head = memory.curatedHeads().find((entry) => entry.key === key);
		if (
			!head ||
			curatedValue(head).ownerId !== ownerId ||
			!memory.curatedInRecall(head, policy) ||
			lessonSignature(curatedValue(head).lesson ?? "") !==
				lessonSignature(candidate.lesson) ||
			Date.parse(head.writtenAt) >
				Date.now() - policy.consolidationDays * DAY_MS
		)
			return;
		return head;
	}

	async function saveNew(
		ownerId: string,
		candidate: Lesson,
		sourceId: string,
		reason: string,
		origin: MemoryProvenance,
		stillRunning: () => boolean,
		policy: MemoryPolicy,
		privateLearning: boolean,
	) {
		const key = curatedMemoryKey(candidate.topic);
		const repeated = renewable(ownerId, key, candidate, policy);
		if (repeated)
			return memory.appendCurated(
				{
					key,
					value: {
						...curatedValue(repeated),
						sourceId,
						reason: `${reason} Confirmed again, so its retention was renewed.`,
						expiresAt: newExpiry(policy),
					},
					provenance: origin,
				},
				(revision) =>
					revision === repeated.revision &&
					stillRunning() &&
					memory.memoryMode(privateLearning) === "automatic" &&
					!memory.hasCuratedSource(ownerId, sourceId),
			);
		const value: CuratedMemoryValue = {
			...candidate,
			ownerId,
			sourceId,
			reason,
			expiresAt: newExpiry(policy),
		};
		return memory.appendCurated(
			{ key, value, provenance: origin },
			(revision) =>
				revision === 0 &&
				stillRunning() &&
				memory.memoryMode(privateLearning) === "automatic" &&
				memory.curatedHeads().length < CURATED_TOPIC_CEILING &&
				memory.activeCuratedCount(policy) < policy.activeNoteLimit &&
				!memory.hasCuratedSource(ownerId, sourceId) &&
				!duplicates(ownerId, key, candidate, policy),
		);
	}

	async function learnFromReport(input: {
		scope: WorkspaceScope;
		ownerId: string;
		agentId: string;
		turnId: string;
		report: AgentRunRef;
		suggestion: string;
		stillRunning: () => boolean;
		tediId?: string;
	}) {
		const {
			scope,
			ownerId,
			agentId,
			turnId,
			report,
			suggestion,
			stillRunning,
		} = input;
		if (!report.lessonAttemptId) return;
		const origin = provenance(scope, agentId, turnId, true);
		const privateLearning =
			(await onlyOpenableBy(scope, ownerId)) &&
			(await memberAgentDefaults(env, scope, ownerId).catch(() => undefined))
				?.privateLearning === true;
		const mode = memory.memoryMode(privateLearning);
		if (mode === "off") return;
		const policy = await readWorkspaceMemoryPolicy(env, scope, input.tediId);
		if (!policy.learnFromRunReports || excludedByPolicy(suggestion, policy))
			return;
		if (mode === "manual" || policy.reviewRunReports) {
			await memory.writeFirstProposal({
				key: `${AREA_LESSON_PREFIX}${report.workItemId}.${report.lessonAttemptId}`,
				value: { lesson: suggestion, workItemId: report.workItemId },
				provenance: origin,
			});
			return;
		}
		const candidate = parseLesson(suggestion, policy);
		if (!candidate) return;
		const attempt = await getRecordedWorkItemAttempt(coreQueryDb(env), {
			orgId: scope.organizationId,
			workItemId: report.workItemId,
			attemptId: report.lessonAttemptId,
		});
		if (
			attempt?.runtimeState !== "finished" ||
			attempt.outcome !== "succeeded" ||
			!resultSupportsLesson(
				attempt.summary?.slice(0, policy.resultExcerptChars) ?? "",
				candidate.lesson,
			) ||
			!(await onlyOpenableBy(scope, ownerId))
		)
			return;
		await saveNew(
			ownerId,
			candidate,
			attempt.id,
			`Supported by completed Work ${report.workItemId}.`,
			origin,
			stillRunning,
			policy,
			privateLearning,
		);
	}

	function inspect(ownerId: string, scope: string, revisionId?: string) {
		if (revisionId) {
			const revision = memory.curatedRevision(ownerId, revisionId);
			return revision && matchesMemoryScope(revision, scope)
				? formatLessonRevision(revision)
				: "No workspace memory revision matched that ID and source or date.";
		}
		const midnight = /^\d{4}-\d{2}-\d{2}$/.test(scope) ? new Date(scope) : null;
		if (midnight && Number.isNaN(midnight.getTime())) return HELP;
		const history = memory.curatedHistory(
			ownerId,
			midnight
				? {
						since: midnight.toISOString(),
						until: new Date(midnight.getTime() + DAY_MS).toISOString(),
					}
				: { source: scope },
		);
		return history.length
			? history.map(formatLessonRevision).join("\n")
			: "No workspace memory changes matched that source or date.";
	}

	async function revise(
		ownerId: string,
		turnId: string,
		request: Extract<MemoryChatRequest, { revisionId: string }>,
		origin: MemoryProvenance,
		stillRunning: () => boolean,
		policy: MemoryPolicy,
	) {
		const revision = memory.curatedRevision(ownerId, request.revisionId);
		if (!revision || !matchesMemoryScope(revision, request.scope))
			return memoryReply(
				"No workspace memory revision matched that ID and source or date.",
			);
		const current = memory
			.curatedHeads()
			.find((head) => head.key === revision.key);
		if (!current || curatedValue(current).ownerId !== ownerId)
			return memoryReply(
				"No workspace memory revision matched that ID and source or date.",
			);
		const prior = curatedValue(revision);
		const { action } = request;
		if (action !== "restore" && revision.revisionId !== current.revisionId)
			return memoryReply(
				"That revision has changed. Check Brief or inspect the source for the current revision.",
			);
		if (action === "restore" && isCuratedActive(current))
			return memoryReply(
				"Restore needs a lesson whose current revision is retired or expired.",
			);
		const previous =
			action === "undo" ? memory.curatedPrevious(revision) : undefined;
		const restored =
			action === "restore" && prior.lesson === null && revision.rolledBackFrom
				? memory.curatedRevision(ownerId, revision.rolledBackFrom)
				: undefined;
		const lesson =
			action === "correct"
				? (request.lesson?.trim() ?? null)
				: action === "restore"
					? restored
						? curatedValue(restored).lesson
						: prior.lesson
					: previous
						? curatedValue(previous).lesson
						: null;
		if (action === "restore" && lesson === null)
			return memoryReply("This revision has no lesson to restore.");
		if (lesson !== null && !safeLesson(lesson, policy))
			return memoryReply(
				"That text cannot be saved as a durable workspace lesson.",
			);
		if (action === "correct" && prior.lesson === null)
			return memoryReply("Restore the retired lesson before correcting it.");
		const reason = {
			undo: "Undone by the workspace owner.",
			restore: "Restored by the workspace owner.",
			correct: "Corrected by the workspace owner.",
		}[action];
		const saved = await memory.appendCurated(
			{
				key: revision.key,
				value: {
					...prior,
					lesson,
					reason,
					sourceId: turnId,
					expiresAt: newExpiry(policy),
				},
				provenance: origin,
			},
			(head) =>
				stillRunning() &&
				head === current.revision &&
				(action !== "correct" || memory.memoryMode() !== "off") &&
				(action !== "restore" ||
					memory.activeCuratedCount(policy) < policy.activeNoteLimit),
			revision.revisionId,
		);
		if (!saved)
			return memoryReply(
				action === "restore" &&
					memory.activeCuratedCount(policy) >= policy.activeNoteLimit
					? `Workspace memory already holds its limit of ${policy.activeNoteLimit} lessons. Undo one before restoring another.`
					: "The revision changed, or workspace learning is off. No change was made.",
			);
		return revisionReply(
			`${reason} ${lesson ?? "This lesson is out of recall."} Revision ${saved.revisionId}.`,
			saved,
		);
	}

	async function respond(
		scope: WorkspaceScope,
		ownerId: string,
		turnId: string,
		request: MemoryChatRequest,
		stillRunning: () => boolean,
		tediId?: string,
		memberChat = false,
	) {
		if (!(await onlyOpenableBy(scope, ownerId)))
			return memoryReply(
				"Only the owner can manage memory in a workspace that only they can open.",
			);
		if (!stillRunning()) return;
		if (request.action === "help") return memoryReply(HELP);
		if (request.action === "inspect")
			return memoryReply(inspect(ownerId, request.scope, request.revisionId));
		const origin = provenance(scope, ownerId, turnId, false);
		const policy = await readWorkspaceMemoryPolicy(env, scope, tediId);
		if (request.action !== "remember")
			return revise(ownerId, turnId, request, origin, stillRunning, policy);
		if (!policy.learnFromOwnerChat)
			return memoryReply(
				"This workspace's memory policy does not save decisions from chat.",
			);
		const candidate = parseLesson(request.text, policy);
		if (!candidate)
			return memoryReply(
				splitLesson(request.text)
					? `That lesson cannot be saved. Keep it between ${policy.minLessonChars} and ${policy.maxLessonChars} characters, without personal details, temporary status or words this workspace's memory policy excludes.`
					: HELP,
			);
		const privateLearning =
			memberChat &&
			(await memberAgentDefaults(env, scope, ownerId).catch(() => undefined))
				?.privateLearning === true;
		const mode = memory.memoryMode(privateLearning);
		if (mode === "off") return memoryReply("Workspace memory learning is off.");
		if (mode === "manual" || policy.reviewOwnerChat) {
			const pending = await memory.writeFirstProposal(
				{
					key: `${AREA_LESSON_PREFIX}chat.${turnId}`,
					value: { lesson: request.text },
					provenance: origin,
				},
				() =>
					stillRunning() &&
					!duplicates(
						ownerId,
						curatedMemoryKey(candidate.topic),
						candidate,
						policy,
					),
			);
			return memoryReply(
				pending
					? policy.reviewOwnerChat
						? "Workspace policy requires review of lessons from chat. The lesson is waiting for your review in Brief."
						: "The lesson is waiting for your review in Brief."
					: "No new proposal was saved. Check Brief for the current mode and decisions.",
				{ status: pending ? "pending" : "no_change" },
			);
		}
		const saved = await saveNew(
			ownerId,
			candidate,
			turnId,
			"Explicit decision or preference from the workspace owner.",
			origin,
			stillRunning,
			policy,
			privateLearning,
		);
		if (saved)
			return revisionReply(
				`Saved to workspace memory. It stays in recall until ${curatedValue(saved).expiresAt.slice(0, 10)}. Source ${turnId}. Revision ${saved.revisionId}.`,
				saved,
			);
		return memoryReply(
			memory.activeCuratedCount(policy) >= policy.activeNoteLimit
				? `No lesson was added: workspace memory already holds its limit of ${policy.activeNoteLimit} lessons. Undo one first.`
				: "No lesson was added. Check Brief for the current mode or inspect the existing lesson before correcting it.",
		);
	}

	return { learnFromReport, respond };
}
