import { call, ORPCError } from "@orpc/server";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import {
	type WorkspaceWorkActionRequest,
	WorkspaceWorkActionRequestSchema,
} from "@tedix/api-contract/schemas/workspace-work-action";
import { workspaceSenderContext } from "./workspace-sender-context";
import {
	SHARED_QUESTION_DECISION_PREFIX,
	sharedQuestionDecisionBody,
} from "@tedix/api-contract/utils/work-interaction-text";

/**
 * Runs one Work, project or schedule change as the person who sent the turn.
 * Every case calls the procedure the screen calls, so comment authorship,
 * stewardship, owner and admin checks and approvals stay where they are.
 */
export async function workspaceWorkAction(
	env: CloudflareEnv,
	input: unknown,
): Promise<unknown> {
	const request = WorkspaceWorkActionRequestSchema.parse(input);
	const context = await workspaceSenderContext(
		env,
		request,
		"workspace-work-action",
	);
	return run(request, { context });
}

/** One key per turn and skill, so a replayed or repeated call returns the same run. */
async function runKey(turnId: string, skillId: string) {
	const digest = new Uint8Array(
		await crypto.subtle.digest(
			"SHA-256",
			new TextEncoder().encode(`${turnId}:${skillId}`),
		),
	).slice(0, 16);
	digest[6] = (digest[6]! & 0x0f) | 0x40;
	digest[8] = (digest[8]! & 0x3f) | 0x80;
	const hex = Array.from(digest, (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function run(
	{ action, workspaceId, turnId }: WorkspaceWorkActionRequest,
	rpc: { context: Awaited<ReturnType<typeof workspaceSenderContext>> },
) {
	switch (action.type) {
		case "taskImport.groups": {
			const { listCasesProcedure } =
				await import("../rpc/routers/work-items/cases");
			const { data, nextCursor } = await call(
				listCasesProcedure,
				{
					projectId: action.projectId,
					cursor: action.cursor,
					stages: ["investigating", "planning", "executing", "monitoring"],
					limit: 50,
				},
				rpc,
			);
			return {
				groups: data.map(({ id, title }) => ({
					id,
					title: wrapUntrustedInput(title, "work_group"),
				})),
				nextCursor,
			};
		}
		case "taskImport.save": {
			const { importTasksProcedure } =
				await import("../rpc/routers/work-items/task-import");
			const { type: _type, ...input } = action;
			return call(importTasksProcedure, input, rpc);
		}
		case "question.askTeammates": {
			const { workInteractionsContractRouter: interactions } =
				await import("../rpc/routers/work-interactions");
			const {
				workItemId,
				subject,
				prompt,
				reason,
				questionGroup,
				firstUserId,
			} = action;
			const request = await call(
				interactions.create,
				{
					kind: "question",
					workItemId,
					subject,
					prompt,
					reason,
					questionGroup,
					requestedFrom: { type: "user", id: firstUserId },
				},
				rpc,
			);
			return { requestId: request.id, url: `/work/interactions/${request.id}` };
		}
		case "question.replies": {
			const { workInteractionsContractRouter: interactions } =
				await import("../rpc/routers/work-interactions");
			const detail = await call(
				interactions.get,
				{ requestId: action.requestId },
				rpc,
			);
			if (
				detail.request.workItemId !== action.workItemId ||
				!detail.questionGroup
			)
				throw new ORPCError("NOT_FOUND", {
					message: "Shared question not found on this task.",
				});
			return detail.questionGroup;
		}
		case "question.recordChoice": {
			const { addCommentProcedure } =
				await import("../rpc/routers/work-items/lifecycle-marketing");
			const { workItemId, questionGroupId, choice, reason } = action;
			const comment = await call(
				addCommentProcedure,
				{
					id: workItemId,
					idempotencyKey: `${SHARED_QUESTION_DECISION_PREFIX}${questionGroupId}`,
					body: sharedQuestionDecisionBody(questionGroupId, choice, reason),
				},
				rpc,
			);
			return { commentId: comment.id, workItemId };
		}
		case "comment.edit":
		case "comment.delete":
		case "relations.list":
		case "relation.add":
		case "relation.remove":
		case "parent.set":
		case "item.snooze":
		case "item.handIn":
		case "item.cancel": {
			const { workItemsContractRouter: items } =
				await import("../rpc/routers/work-items");
			switch (action.type) {
				case "comment.edit":
					await call(
						items.editComment,
						{
							id: action.workItemId,
							commentId: action.commentId,
							body: action.body,
						},
						rpc,
					);
					return { commentId: action.commentId, edited: true };
				case "comment.delete":
					return call(
						items.deleteComment,
						{ id: action.workItemId, commentId: action.commentId },
						rpc,
					);
				case "relations.list":
					return call(
						items.listRelations,
						{ workItemId: action.workItemId, limit: 200 },
						rpc,
					);
				case "relation.add":
					await call(
						items.addRelation,
						{
							id: action.workItemId,
							toWorkItemId: action.toWorkItemId,
							relationType: action.kind,
						},
						rpc,
					);
					return { added: true };
				case "relation.remove":
					return call(
						items.removeRelation,
						{
							workItemId: action.workItemId,
							relatedWorkItemId: action.relatedWorkItemId,
							kind: action.kind,
						},
						rpc,
					);
				case "parent.set":
					await call(
						items.setParent,
						{
							id: action.workItemId,
							parentWorkItemId: action.parentWorkItemId,
						},
						rpc,
					);
					return { parentWorkItemId: action.parentWorkItemId };
				case "item.snooze":
					await call(
						items.snooze,
						{ id: action.workItemId, until: action.until },
						rpc,
					);
					return { snoozedUntil: action.until };
				case "item.handIn": {
					const item = await call(
						items.handInHumanTask,
						{
							id: action.workItemId,
							expectedVersion: action.expectedVersion,
							note: action.note,
						},
						rpc,
					);
					return { id: item.id, handedInAt: item.handedInAt };
				}
				case "item.cancel": {
					const item = await call(
						items.cancel,
						{ id: action.workItemId, reason: action.reason },
						rpc,
					);
					return { id: item.id, disposition: item.disposition };
				}
			}
			break;
		}
		case "request.snooze": {
			const { workInteractionsContractRouter } =
				await import("../rpc/routers/work-interactions");
			try {
				await call(
					workInteractionsContractRouter.snooze,
					{
						requestId: action.requestId,
						expectedVersion: action.expectedVersion,
						until: action.until,
					},
					rpc,
				);
			} catch (error) {
				// A client error means the one write never ran. Its class does not
				// survive the call back to the chat, so return it as a value.
				if (
					error instanceof ORPCError &&
					[
						"BAD_REQUEST",
						"FORBIDDEN",
						"NOT_FOUND",
						"CONFLICT",
						"UNPROCESSABLE_CONTENT",
					].includes(error.code)
				)
					return { notApplied: error.message };
				throw error;
			}
			return { requestId: action.requestId, snoozedUntil: action.until };
		}
		case "project.listGoals": {
			const { tediObjectivesContractRouter } =
				await import("../rpc/routers/tedi-objectives");
			const { data, pagination } = await call(
				tediObjectivesContractRouter.list,
				{ limit: 50, offset: action.offset },
				rpc,
			);
			return {
				goals: data.map(({ id, title, status }) => ({
					id,
					title: wrapUntrustedInput(title, "project_goal"),
					status,
				})),
				nextOffset: pagination.hasMore
					? pagination.offset + pagination.limit
					: null,
			};
		}
		case "goal.measurement.read":
		case "goal.measurement.update": {
			const [{ projectsContractRouter }, { tediObjectivesContractRouter }] =
				await Promise.all([
					import("../rpc/routers/projects"),
					import("../rpc/routers/tedi-objectives"),
				]);
			const project = await call(
				projectsContractRouter.get,
				{ id: action.projectId },
				rpc,
			);
			const goalId = project.objective?.id;
			if (!goalId)
				throw new ORPCError("NOT_FOUND", {
					message: "This project has no goal.",
				});
			if (action.type === "goal.measurement.update" && goalId !== action.goalId)
				throw new ORPCError("CONFLICT", {
					message: "The project goal changed. Read it again before saving.",
				});
			const goal =
				action.type === "goal.measurement.read"
					? await call(
							tediObjectivesContractRouter.getById,
							{ id: goalId },
							rpc,
						)
					: await call(
							tediObjectivesContractRouter.update,
							{ id: goalId, metricChange: action.metricChange },
							rpc,
						);
			const { metric } = goal;
			return {
				goalId: goal.id,
				title: wrapUntrustedInput(goal.title, "goal_title"),
				status: goal.status,
				metric: metric
					? {
							...metric,
							readings: metric.readings.slice(0, 8),
							readingCount: metric.readings.length,
						}
					: null,
			};
		}
		case "project.create":
		case "factory.create":
		case "factory.archive":
		case "project.update":
		case "project.archive":
		case "project.restore":
		case "factory.pause":
		case "factory.resume": {
			const { projectsContractRouter: projects } =
				await import("../rpc/routers/projects");
			switch (action.type) {
				case "project.create": {
					const { type: _type, ...project } = action;
					const created = await call(projects.create, project, rpc);
					return { projectId: created.id, key: created.key };
				}
				case "factory.create":
					return call(
						projects.createFactory,
						{ workspaceId, ...action.input },
						rpc,
					);
				case "factory.archive":
					return call(
						projects.archiveFactory,
						{ factory: action.factory },
						rpc,
					);
				case "project.update": {
					const { type: _type, projectId, ...changes } = action;
					const project = await call(
						projects.update,
						{ id: projectId, ...changes },
						rpc,
					);
					return {
						projectId,
						name: project.name,
						description: project.description,
						targetDate: project.targetDate,
						objectiveId: project.objectiveId,
					};
				}
				case "project.archive": {
					const project = await call(
						projects.archive,
						{ id: action.projectId },
						rpc,
					);
					return { projectId: action.projectId, status: project.status };
				}
				case "project.restore": {
					const project = await call(
						projects.restore,
						{ id: action.projectId },
						rpc,
					);
					return { projectId: action.projectId, status: project.status };
				}
				case "factory.pause":
					return call(projects.pauseFactory, { factory: action.factory }, rpc);
				case "factory.resume":
					return call(projects.resumeFactory, { factory: action.factory }, rpc);
			}
			break;
		}
		case "skill.run":
		case "skill.link":
		case "skill.unlink": {
			const { link, runNow, unlink } =
				await import("../rpc/routers/schedule-actions");
			const skill = { workspaceId, skillId: action.skillId };
			if (action.type === "skill.link") return call(link, skill, rpc);
			if (action.type === "skill.unlink") return call(unlink, skill, rpc);
			try {
				return await call(
					runNow,
					{ ...skill, idempotencyKey: await runKey(turnId, action.skillId) },
					rpc,
				);
			} catch (error) {
				// Only these checks precede dispatch. A lost runtime response is still unknown.
				if (
					error instanceof ORPCError &&
					error.cause &&
					typeof error.cause === "object" &&
					"reason" in error.cause
				) {
					if (error.cause.reason === "workspace_skill_unavailable")
						return {
							notApplied:
								"This workspace cannot run that skill. Check that it is linked and has an assigned tedi.",
						};
					if (error.cause.reason === "workspace_skill_no_workflow")
						return {
							notApplied:
								"This skill has no executable workflow. Choose a workflow or configure the schedule to follow the skill instructions.",
						};
				}
				throw error;
			}
		}
		case "calendar.list":
		case "calendar.calendars":
		case "calendar.configure":
		case "calendar.preview":
		case "calendar.previewCompensation": {
			const { calendarCoordinatorContractRouter: calendar } =
				await import("../rpc/routers/calendar-coordinator");
			switch (action.type) {
				case "calendar.list":
					return call(calendar.list, { workspaceId }, rpc);
				case "calendar.calendars":
					return call(calendar.listCalendars, action.account, rpc);
				case "calendar.configure":
					return call(
						calendar.configure,
						{ ...action.input, workspaceId },
						rpc,
					);
				case "calendar.preview":
					return call(
						calendar.preview,
						{ id: action.id, expectedRevision: action.expectedRevision },
						rpc,
					);
				case "calendar.previewCompensation": {
					const { type: _type, ...plan } = action;
					return call(calendar.previewCompensation, plan, rpc);
				}
			}
			break;
		}
	}
}
