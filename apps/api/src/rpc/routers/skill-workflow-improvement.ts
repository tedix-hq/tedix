/** Workflow improvement proposals, inspection, and activation. */

import { adoptSkillImprovementCopy } from "@tedix/db/queries/cognitive/skill-improvement-cleanup";
import { getSkillEntry } from "@tedix/db/queries/cognitive/skill-lookups";
import { invalidateSkillCaches } from "../../services/skill-cache-invalidation";
import { listRunArtifacts } from "@tedix/db/queries/artifact-reads";
import { AUTHZ } from "../orpc-authorization";
import { createError, ErrorCodes } from "../orpc";
import { withOrg } from "../org-scope";
import {
	getSkillRunForEnvironment,
	requireOwnedTedi,
} from "./cognitive-skill-runs/shared";
import {
	createSkillFromInput,
	syncSkillScheduleProjection,
	validatedSkillSchedule,
} from "./cognitive-skill-shared";
import {
	appendRevisionReasoning,
	authedSkills,
	sha256Digest,
} from "./cognitive-shared";
import { isSignInSkillActivator } from "./skill-activator-checks";
import {
	WORKFLOW_IMPROVEMENT_TAG,
	BASELINE_RUN_TAG_PREFIX,
	BASELINE_WORKFLOW_TAG_PREFIX,
	CANDIDATE_WORKFLOW_TAG_PREFIX,
	assertWorkflowImprovementProposal,
	isWorkflowImprovementBaselineTerminal,
	workflowCertificationPassed,
	validateWorkflowImprovementEntry,
	workflowImprovementGovernance,
} from "./skill-workflow-improvement-checks";
import { getSkillWorkshopProposal } from "./skill-workshop-shared";

export const skillsProposeWorkflowImprovement =
	authedSkills.proposeWorkflowImprovement
		.use(AUTHZ.tedisWrite)
		.use(withOrg)
		.handler(async ({ input, context }) => {
			const orgId = context.organizationId;
			const baselineRun = await getSkillRunForEnvironment(
				context,
				input.baselineRunId,
				orgId,
			);
			if (!baselineRun) {
				throw createError(ErrorCodes.NOT_FOUND, "Baseline skill run not found");
			}
			if (!isWorkflowImprovementBaselineTerminal(baselineRun.status)) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Baseline run must be terminal before it can ground an improvement proposal",
				);
			}
			if (!baselineRun.workflowSource) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Baseline run has no pinned workflow source",
				);
			}
			const tediId = input.tediId ?? context.tediId ?? baselineRun.tediId;
			if (tediId !== baselineRun.tediId) {
				throw createError(ErrorCodes.NOT_FOUND, "Baseline skill run not found");
			}
			await requireOwnedTedi(context, tediId, orgId);

			const baseline = await getSkillEntry(
				context.db,
				baselineRun.skillId,
				orgId,
			);
			if (!baseline) {
				throw createError(ErrorCodes.NOT_FOUND, "Baseline skill not found");
			}
			if (
				baseline.tags?.includes(WORKFLOW_IMPROVEMENT_TAG) ||
				baseline.lifecycleState === "draft" ||
				baseline.lifecycleState === "stale" ||
				baseline.lifecycleState === "archived"
			) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Workflow improvements require an active, proven, or crystallized canonical skill",
				);
			}
			if (baselineRun.skillRevision !== baseline.revision) {
				throw createError(
					ErrorCodes.CONFLICT,
					`Baseline advanced from observed revision ${baselineRun.skillRevision} to ${baseline.revision}; execute the current revision before proposing an improvement`,
				);
			}
			const baselineWorkflowSha256 = await sha256Digest(
				baselineRun.workflowSource,
			);
			const candidateWorkflowSha256 = await sha256Digest(
				input.files["scripts/workflow.ts"]!,
			);
			if (baselineWorkflowSha256 === candidateWorkflowSha256) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Candidate workflow source is identical to the observed baseline",
				);
			}

			const proposalTitle = `${(baseline.slug ?? "workflow").slice(0, 38)} improvement ${crypto.randomUUID().slice(0, 8)}`;
			const proposalTags = [
				...(input.tags ?? baseline.tags ?? []).filter(
					(tag) =>
						tag !== WORKFLOW_IMPROVEMENT_TAG &&
						!tag.startsWith(BASELINE_RUN_TAG_PREFIX) &&
						!tag.startsWith(BASELINE_WORKFLOW_TAG_PREFIX) &&
						!tag.startsWith(CANDIDATE_WORKFLOW_TAG_PREFIX),
				),
				WORKFLOW_IMPROVEMENT_TAG,
				`${BASELINE_RUN_TAG_PREFIX}${baselineRun.id}`,
				`${BASELINE_WORKFLOW_TAG_PREFIX}${baselineWorkflowSha256}`,
				`${CANDIDATE_WORKFLOW_TAG_PREFIX}${candidateWorkflowSha256}`,
			];
			const { entry: proposal } = await createSkillFromInput(context, orgId, {
				title: proposalTitle,
				description: input.description ?? baseline.description ?? undefined,
				summary: input.summary ?? baseline.summary ?? undefined,
				content: input.content,
				files: input.files,
				tediId,
				visibility: "private",
				lifecycleState: "draft",
				revisionReasoning: `Workflow improvement proposed from run ${baselineRun.id} at baseline revision ${baseline.revision}. ${input.reason}\nBaseline ${baselineWorkflowSha256}; candidate ${candidateWorkflowSha256}.`,
				inputSchema: baseline.inputSchema ?? undefined,
				agentSkillsFormat: baseline.agentSkillsFormat ?? undefined,
				appId: baseline.appId ?? undefined,
				toolIds: baseline.toolIds ?? undefined,
				tags: proposalTags,
				audience: baseline.audience ?? undefined,
				preconditions: baseline.preconditions ?? undefined,
				sourceSkillId: baseline.id,
				sourceRevision: baseline.revision,
			});
			const validation = await validateWorkflowImprovementEntry(
				context,
				proposal,
			);
			return {
				proposal,
				validation,
				governance: await workflowImprovementGovernance(
					proposal,
					"pending_activation",
				),
			};
		});

export const skillsInspectWorkflowImprovement =
	authedSkills.inspectWorkflowImprovement
		.use(AUTHZ.tedisRead)
		.use(withOrg)
		.handler(async ({ input, context }) => {
			const orgId = context.organizationId;
			const proposal = await getSkillWorkshopProposal(context, orgId, {
				id: input.id,
			});
			assertWorkflowImprovementProposal(proposal);
			if (input.tediId && proposal.tediId !== input.tediId) {
				throw createError(ErrorCodes.NOT_FOUND, "Proposal not found");
			}
			const baseline = await getSkillEntry(
				context.db,
				proposal.sourceSkillId!,
				orgId,
			);
			if (!baseline) {
				throw createError(ErrorCodes.NOT_FOUND, "Baseline skill not found");
			}
			const adoption = proposal.improvementAdoption;
			return {
				proposal,
				baseline,
				validation: await validateWorkflowImprovementEntry(context, proposal),
				stale: baseline.revision !== proposal.sourceRevision,
				governance: await workflowImprovementGovernance(
					proposal,
					adoption ? "activated" : "pending_activation",
					adoption?.certificationRunId ?? null,
				),
			};
		});

export const skillsActivateWorkflowImprovement =
	authedSkills.activateWorkflowImprovement
		.use(AUTHZ.tedisWrite)
		.use(withOrg)
		.handler(async ({ input, context }) => {
			// Any authorized caller (human or agent) may activate: the unchanged
			// baseline and a passing certification run of this exact proposal are the gate.
			const orgId = context.organizationId;
			const proposal = await getSkillWorkshopProposal(context, orgId, {
				id: input.id,
			});
			assertWorkflowImprovementProposal(proposal);
			const baseline = await getSkillEntry(
				context.db,
				proposal.sourceSkillId!,
				orgId,
			);
			if (!baseline) {
				throw createError(ErrorCodes.NOT_FOUND, "Baseline skill not found");
			}
			if (baseline.revision !== proposal.sourceRevision) {
				throw createError(
					ErrorCodes.CONFLICT,
					`Baseline revision changed from ${proposal.sourceRevision} to ${baseline.revision}; rebase and recertify the proposal`,
				);
			}
			const certificationRun = await getSkillRunForEnvironment(
				context,
				input.certificationRunId,
				orgId,
			);
			const certificationArtifacts = certificationRun
				? await listRunArtifacts(
						context.db,
						{ organizationId: orgId },
						certificationRun.id,
					)
				: [];
			if (
				!certificationRun ||
				certificationRun.skillId !== proposal.id ||
				certificationRun.status !== "completed" ||
				!workflowCertificationPassed(
					certificationRun.result,
					certificationArtifacts,
				)
			) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Activation requires a completed, failure-free run of this proposal whose result contains certification.passed=true or certification.overallStatus='passed'",
				);
			}
			const candidateSource = proposal.files?.["scripts/workflow.ts"];
			if (
				certificationRun.skillRevision !== proposal.revision ||
				!candidateSource ||
				certificationRun.workflowSource !== candidateSource
			) {
				throw createError(
					ErrorCodes.CONFLICT,
					"Certification does not match the current proposal revision and workflow source; recertify the proposal",
				);
			}
			const validation = await validateWorkflowImprovementEntry(
				context,
				proposal,
			);
			if (!validation.valid) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Workflow improvement is no longer valid",
					{ validation },
				);
			}
			const schedule = validatedSkillSchedule(
				proposal.content,
				baseline.tediId,
			);
			const adopted = await adoptSkillImprovementCopy(context.db, {
				baseline,
				proposal,
				baselineUpdates: {
					content: proposal.content,
					files: proposal.files ?? null,
					description: proposal.description ?? baseline.description,
					summary: proposal.summary ?? baseline.summary,
					inputSchema: proposal.inputSchema ?? baseline.inputSchema,
					agentSkillsFormat:
						proposal.agentSkillsFormat ?? baseline.agentSkillsFormat,
					appId: proposal.appId ?? baseline.appId,
					toolIds: proposal.toolIds ?? baseline.toolIds,
					tags: (proposal.tags ?? []).filter(
						(tag) =>
							tag !== WORKFLOW_IMPROVEMENT_TAG &&
							!tag.startsWith(BASELINE_RUN_TAG_PREFIX) &&
							!tag.startsWith(BASELINE_WORKFLOW_TAG_PREFIX) &&
							!tag.startsWith(CANDIDATE_WORKFLOW_TAG_PREFIX),
					),
					audience: proposal.audience ?? baseline.audience,
					preconditions: proposal.preconditions ?? baseline.preconditions,
					revision: baseline.revision + 1,
					revisionReasoning: appendRevisionReasoning(
						baseline,
						`Workflow improvement ${proposal.id} activated by ${isSignInSkillActivator(context) ? `user ${context.user!.sub}` : `${context.authType} caller${context.tediId ? ` (tedi ${context.tediId})` : ""}`} after certified run ${certificationRun.id}: ${input.reason}`,
					),
				},
				proposalUpdates: {
					lifecycleState: "archived",
					improvementAdoption: {
						activatedIntoRevision: baseline.revision + 1,
						certificationRunId: certificationRun.id,
						adoptedAt: new Date().toISOString(),
						reason: input.reason,
					},
					revision: proposal.revision + 1,
					revisionReasoning: appendRevisionReasoning(
						proposal,
						`Activated into canonical skill ${baseline.id} revision ${baseline.revision + 1}.`,
					),
				},
			});
			if (!adopted)
				throw createError(
					ErrorCodes.CONFLICT,
					"The skill or improvement changed during adoption. Review it again.",
				);
			invalidateSkillCaches(context, orgId, "skill.updated");
			const activatedBaseline = await getSkillEntry(
				context.db,
				baseline.id,
				orgId,
			);
			if (!activatedBaseline)
				throw createError(
					ErrorCodes.INTERNAL_SERVER_ERROR,
					"Activated skill not found",
				);
			await syncSkillScheduleProjection(context, activatedBaseline, schedule);
			const archivedProposal = await getSkillEntry(
				context.db,
				proposal.id,
				orgId,
			);
			return {
				baseline: activatedBaseline,
				proposal: archivedProposal ?? proposal,
				governance: await workflowImprovementGovernance(
					proposal,
					"activated",
					certificationRun.id,
				),
			};
		});
