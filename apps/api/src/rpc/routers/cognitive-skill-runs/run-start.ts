import { insertAuditEvent } from "@tedix/db/queries/audit/write";
import { getSkillRun } from "@tedix/db/queries/skill-runs/reports";
import {
	isPendingSkillWorkflowAdmission,
	kernelRunStatusToSubmissionOutcome,
	recordTediSubmissionStarted,
	settleTediSubmission,
} from "../../../kernel/runtime-submission-bridge";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { validatePersonalRunSources } from "../../../services/personal-resource-delegation-run";
import { callSkillRuntime } from "../../../services/skill-runtime-client";
import { AUTHZ } from "../../orpc-authorization";
import { withOrg } from "../../org-scope";
import { authedSkills } from "../cognitive-shared";
import { skillRunCreatedBy, skillRunOriginTediRunId } from "./run-attribution";
import { resolveSkillWorkflowInput } from "./run-input";
import type { SkillRuntimeRunResponse } from "./shared";

export const skillsRunWorkflow = authedSkills.runWorkflow
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ input, context, errors }) => {
		const orgId = context.organizationId;
		const { skill, workflowSource, skillDoc, capabilityManifest } =
			await resolveSkillWorkflowInput(context, orgId, input);
		// Interactive clients send false before prompting. Existing automation
		// omits the flag; its tool calls remain subject to gateway checks.
		if (
			input.confirmDestructive === false &&
			capabilityManifest.expectedAnnotations.destructive === true
		) {
			throw errors.PRECONDITION_FAILED({
				data: { skillRevision: skill.revision },
			});
		}
		const resourceAccessEnvelope = input.resourceAccessEnvelope
			? await validatePersonalRunSources(context, {
					tediId: input.tediId,
					skillId: skill.id,
					resourceAccessEnvelope: input.resourceAccessEnvelope,
				})
			: undefined;

		const createdBy = skillRunCreatedBy(context);
		const originTediRunId = skillRunOriginTediRunId(context, input.tediId);

		// The runtime pins source, manifest and revision in the run row so
		// subsequent skill edits don't affect a run in flight.
		const dispatched = await callSkillRuntime<SkillRuntimeRunResponse>(
			context,
			"/run",
			{
				runId: input.runId,
				certification: input.certification ?? false,
				createdBy,
				...(originTediRunId ? { originTediRunId } : {}),
				workItemId: input.workItemId,
				idempotencyKey: input.idempotencyKey,
				skillId: skill.id,
				skillSlug: skill.slug,
				skillRevision: skill.revision ?? null,
				orgId,
				tediId: input.tediId,
				params: input.params ?? {},
				workflowSource,
				skillDoc,
				capabilityManifest,
				resourceAccessEnvelope,
			},
		);

		if (input.certification) {
			await insertAuditEvent(context.db, {
				id: `skill-certification:${dispatched.runId}`,
				ignoreDuplicates: true,
				organizationId: orgId,
				actorId: context.user!.sub!,
				actorType: "user",
				action: "skill.certification.started",
				resourceType: "skill_run",
				resourceId: dispatched.runId,
				metadata: {
					skillId: skill.id,
					revision: skill.revision,
					certification: true,
					reason: input.reason ?? null,
				},
			});
		}

		// Durable submission ledger (tedi subject, skill_workflow source): admit at
		// dispatch, then immediately settle a fast terminal recovery response.
		// Later status reads retain the same exactly-once settlement path.
		await recordTediSubmissionStarted(context.db, {
			tediId: input.tediId,
			runId: dispatched.runId,
			organizationId: orgId,
			sourceKind: "skill_workflow",
		});
		const dispatchedOutcome = kernelRunStatusToSubmissionOutcome(
			dispatched.status ?? "queued",
		);
		const dispatchedRun = await getSkillRun(
			context.db,
			dispatched.runId,
			orgId,
			context.env.ENVIRONMENT,
		);
		if (
			dispatchedOutcome &&
			dispatchedRun &&
			!dispatchedRun.restartRequestedAt &&
			!isPendingSkillWorkflowAdmission(dispatchedRun)
		) {
			await settleTediSubmission(context.db, {
				runId: dispatched.runId,
				organizationId: orgId,
				outcome: dispatchedOutcome,
				error: null,
				expectedWorkflowExecutionEpoch: dispatched.executionEpoch ?? 0,
			});
		}

		if (
			capabilityManifest.rationale.mode !== "off" &&
			!dispatched.deduplicated
		) {
			try {
				const { createRationaleRecord } =
					await import("@tedix/db/queries/rationale-records/writes");
				const id = crypto.randomUUID();
				const nowIso = new Date().toISOString();
				await createRationaleRecord(context.db, {
					id,
					tediId: input.tediId,
					orgId,
					action: `Skill workflow dispatched: ${skill.slug}`,
					rationale: `Started workflow ${skill.slug} run ${dispatched.runId} for tedi ${input.tediId}. Run-pinned source ensures the workflow loads exactly the code at dispatch time across hibernations.`,
					category: "optimization",
					confidence: 0.9,
					evidence: {
						kind: "skill_workflow_dispatch",
						skillId: skill.id,
						skillSlug: skill.slug,
						skillRevision: skill.revision ?? null,
						runId: dispatched.runId,
						runUri: `skill://runs/${dispatched.runId}`,
						tediId: input.tediId,
					},
					runId: dispatched.runId,
					createdAt: nowIso,
				});
				// The runtime settles the open decision and attaches tool receipts.
				// Re-read to close the race with a run that finished before creation.
				const current = await getSkillRun(
					context.db,
					dispatched.runId,
					orgId,
					context.env.ENVIRONMENT,
				);
				if (
					current &&
					(current.status === "completed" ||
						current.status === "failed" ||
						current.status === "canceled")
				) {
					const { reconcileSkillWorkflowDispatchRationale } =
						await import("@tedix/db/queries/rationale-records/workflow");
					await reconcileSkillWorkflowDispatchRationale(context.db, {
						runId: current.id,
						status: current.status,
						error: current.error,
						completedAt: current.completedAt ?? undefined,
					});
				}
			} catch (err) {
				console.warn("[skillsRunWorkflow] dispatch rationale emit failed", {
					exception: safeExceptionTopology(err),
				});
			}
		}

		return {
			runId: dispatched.runId,
			workflowInstanceId: dispatched.workflowInstanceId,
			status: dispatched.status ?? "queued",
			idempotencyKey: dispatched.idempotencyKey ?? input.idempotencyKey ?? null,
			workItemId: input.workItemId ?? null,
			deduplicated: dispatched.deduplicated ?? false,
		};
	});
