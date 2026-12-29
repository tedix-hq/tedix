import { call } from "@orpc/server";
import type { WorkspaceTeamRecordRead } from "@tedix/api-contract/schemas/workspace-team";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import type { BaseContext } from "../rpc/orpc";

const PAGE = 50;
/** The newest messages of a thread, each cut to this many characters. */
const THREAD_MESSAGES = 20;
const MESSAGE_CHARS = 5_000;
/** The newest events of one run. */
const TIMELINE_EVENTS = 100;
const SOURCE_CHARS = 20_000;

const email = () =>
	import("../rpc/routers/tedi-email").then((m) => m.tediEmailContractRouter);
const skills = () =>
	import("../rpc/routers/cognitive").then((m) => m.skillsContractRouter);
const rationale = () =>
	import("../rpc/routers/rationale-records").then(
		(m) => m.rationaleRecordsContractRouter,
	);

const quoted = (value: unknown, source: string) =>
	wrapUntrustedInput(
		typeof value === "string" ? value : JSON.stringify(value),
		source,
	);

const source = (value: string | null | undefined, name: string) =>
	value ? quoted(value.slice(0, SOURCE_CHARS), name) : null;

/** Past records of tedis and skills: mail, runs, decisions and suggestions. */
export async function readTeamRecords(
	context: BaseContext,
	organizationId: string,
	input: WorkspaceTeamRecordRead,
): Promise<unknown> {
	const rpc = { context };
	switch (input.what) {
		case "tediInbox": {
			const { threads, nextCursor } = await call(
				(await email()).listInbox,
				{
					tediId: input.tediId,
					limit: PAGE,
					...(input.search ? { query: input.search } : {}),
					...(input.unread === undefined ? {} : { unread: input.unread }),
					...(input.status ? { status: input.status } : {}),
					...(input.cursor ? { cursor: input.cursor } : {}),
				},
				rpc,
			);
			return {
				threads: threads.map((thread) => ({
					id: thread.id,
					status: thread.status,
					unread: thread.unreadCount,
					senderTrust: thread.senderTrust,
					lastMessageAt: thread.lastMessageAt,
					latest: thread.latestMessage
						? quoted(
								{
									from: thread.latestMessage.fromAddr,
									subject: thread.latestMessage.subject,
									preview: thread.latestMessage.bodyPreview ?? null,
								},
								"tedi_email",
							)
						: null,
				})),
				nextCursor,
			};
		}
		case "tediEmailThread": {
			// Reading here leaves the thread unread for the tedi and the page.
			const { thread, messages } = await call(
				(await email()).readThread,
				{ tediId: input.tediId, threadId: input.threadId },
				rpc,
			);
			return {
				id: thread.id,
				status: thread.status,
				senderTrust: thread.senderTrust,
				olderMessages: Math.max(0, messages.length - THREAD_MESSAGES),
				messages: messages.slice(-THREAD_MESSAGES).map((message) => ({
					id: message.id,
					direction: message.direction,
					at: message.receivedAt ?? message.sentAt ?? null,
					status: message.status,
					cut: (message.textBody?.length ?? 0) > MESSAGE_CHARS,
					content: quoted(
						{
							from: message.fromAddr,
							to: message.to.map(({ email }) => email),
							subject: message.subject,
							text: message.textBody?.slice(0, MESSAGE_CHARS) ?? null,
							attachments: message.attachments?.map(
								({ filename }) => filename ?? null,
							),
						},
						"tedi_email",
					),
				})),
			};
		}
		case "skillRuns": {
			const { runs } = await call(
				(await skills()).runWorkflowHistory,
				{
					limit: PAGE,
					offset: input.offset ?? 0,
					// Reading must not repair or restart anything.
					reconcile: false,
					...(input.tediId ? { tediId: input.tediId } : {}),
					...(input.skillId ? { skillId: input.skillId } : {}),
				},
				rpc,
			);
			return {
				runs: runs.map((run) => ({
					id: run.id,
					skillId: run.skillId,
					tediId: run.tediId,
					status: run.status,
					outcome: run.outcome ?? null,
					trigger: run.trigger ?? null,
					revision: run.skillRevision ?? null,
					startedAt: run.startedAt ?? null,
					completedAt: run.completedAt ?? null,
					notes:
						run.errorPreview || run.resultSummary
							? quoted(
									{
										error: run.errorPreview ?? null,
										result: run.resultSummary ?? null,
									},
									"skill_run",
								)
							: null,
				})),
			};
		}
		case "skillRunTimeline": {
			const { run, coverage, phases, events, warnings } = await call(
				(await skills()).getWorkflowRunTimeline,
				{ runId: input.runId },
				rpc,
			);
			return {
				run,
				coverage,
				warnings,
				phases,
				earlierEvents: Math.max(0, events.length - TIMELINE_EVENTS),
				events: events
					.slice(-TIMELINE_EVENTS)
					.map(({ kind, name, startedAt, durationMs, outcome, status }) => ({
						kind,
						name,
						startedAt,
						durationMs,
						outcome,
						status,
					})),
			};
		}
		case "skillRevisions": {
			const { revisions, savedVersions, mayBeTruncated } = await call(
				(await skills()).listWorkflowRevisions,
				{
					skillId: input.skillId,
					limit: PAGE,
					...(input.tediId ? { tediId: input.tediId } : {}),
				},
				rpc,
			);
			return { revisions, savedVersions, mayBeTruncated };
		}
		case "savedSkillVersion": {
			const { content, files } = await call(
				(await skills()).getSavedVersion,
				{ skillId: input.skillId, revision: input.revision },
				rpc,
			);
			return {
				instructions: source(content, "skill_content"),
				cut: content.length > SOURCE_CHARS,
				filePaths: quoted(Object.keys(files ?? {}), "skill_file_paths"),
			};
		}
		case "skillRevision": {
			const { revision, workflowSource, skillDoc } = await call(
				(await skills()).getWorkflowRevision,
				{ runId: input.runId, includeSource: true },
				rpc,
			);
			return {
				revision,
				instructions: source(skillDoc, "skill_content"),
				workflow: source(workflowSource, "skill_workflow"),
				cut:
					(skillDoc?.length ?? 0) > SOURCE_CHARS ||
					(workflowSource?.length ?? 0) > SOURCE_CHARS,
			};
		}
		case "skillRevisionChanges": {
			const { baseline, candidate, changes } = await call(
				(await skills()).compareWorkflowRevisions,
				{
					baselineRunId: input.baselineRunId,
					candidateRunId: input.candidateRunId,
					includeSource: false,
				},
				rpc,
			);
			return { baseline, candidate, changes };
		}
		case "reasons": {
			const { data, pagination } = await call(
				(await rationale()).list,
				{
					limit: PAGE,
					offset: input.offset ?? 0,
					...(input.tediId ? { tediId: input.tediId } : {}),
					...(input.search ? { search: input.search } : {}),
				},
				rpc,
			);
			return {
				reasons: data.map((record) => ({
					id: record.id,
					tediId: record.tediId,
					category: record.category,
					outcome: record.outcomeStatus,
					createdAt: record.createdAt,
					decided: quoted(record.action, "tedi_decision"),
				})),
				total: pagination.total,
			};
		}
		case "reason": {
			const record = await call(
				(await rationale()).getById,
				{ id: input.reasonId },
				rpc,
			);
			return {
				id: record.id,
				tediId: record.tediId,
				category: record.category,
				confidence: record.confidence,
				outcome: record.outcomeStatus,
				workItemId: record.workItemId,
				createdAt: record.createdAt,
				completedAt: record.completedAt,
				content: quoted(
					{
						decided: record.action,
						why: record.rationale,
						evidence: record.evidence,
						result: record.outcome,
					},
					"tedi_decision",
				),
			};
		}
		case "decisionHistory": {
			const router = (await import("../rpc/routers/decision-graph"))
				.decisionGraphContractRouter;
			const found = await call(
				router.getContext,
				{ cardId: input.cardId },
				rpc,
			);
			return { history: quoted(found, "decision_history") };
		}
		case "suggestions": {
			const router = (await import("../rpc/routers/learning-feedback"))
				.learningFeedbackContractRouter;
			const { proposals } = await call(
				router.listImprovements,
				{ limit: PAGE, ...(input.tediId ? { tediId: input.tediId } : {}) },
				rpc,
			);
			return {
				suggestions: proposals.map((proposal) => ({
					id: proposal.id,
					tediId: proposal.tediId,
					about: { kind: proposal.subjectKind, id: proposal.subjectId },
					status: proposal.status,
					createdAt: proposal.createdAt,
					suggestion: quoted(proposal.recommendation, "learning_suggestion"),
				})),
			};
		}
		case "membershipCheck": {
			const router = (await import("../rpc/routers/members"))
				.membersContractRouter;
			const { checkedAt, matchedCount, divergences } = await call(
				router.getMembershipReconciliation,
				{ organizationId },
				rpc,
			);
			return {
				checkedAt,
				matched: matchedCount ?? null,
				differences: divergences.map(({ kind, memberId, email, role }) => ({
					kind,
					memberId,
					email,
					role,
				})),
			};
		}
	}
}
