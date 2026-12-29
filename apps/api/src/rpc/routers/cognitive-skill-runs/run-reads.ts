import { listWorkflowRunEpochEvidence } from "@tedix/db/queries/skill-run-epochs";
import { getSkillRun } from "@tedix/db/queries/skill-runs/reports";
import type { SkillRun } from "@tedix/db/schema/cognitive";
import { summarizeSkillRunArtifact } from "../../../services/skill-workflow-artifacts";
import { parseSkillWorkflowRecords } from "../../../services/skill-workflow-inspection";
import { AUTHZ, withRunFiguresWithheld } from "../../orpc-authorization";
import { createError, ErrorCodes } from "../../orpc";
import { withOrg } from "../../org-scope";
import { authedSkills } from "../cognitive-shared";
import {
	parseSkillWorkflowRuntimeProvenance,
	parseSkillWorkflowRuntimeVariants,
	skillWorkflowRevision,
} from "../cognitive-skill-run-provenance";
import {
	getSkillRunForEnvironment,
	publicSkillRun,
	requireWorkflowRunTedi,
	resolveSkillRunArtifacts,
} from "./shared";
import { reconcileSkillRunWithEngine } from "./run-reconciliation";

export const skillsRunWorkflowStatus = authedSkills.runWorkflowStatus
	.use(AUTHZ.tedisRead)
	.use(withRunFiguresWithheld)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const run = await getSkillRun(
			context.db,
			input.runId,
			orgId,
			context.env.ENVIRONMENT,
		);
		if (!run) throw createError(ErrorCodes.NOT_FOUND, "Skill run not found");
		requireWorkflowRunTedi(run, input.tediId);

		const reconciled = await reconcileSkillRunWithEngine(
			context,
			orgId,
			run as SkillRun,
		);
		return publicSkillRun(reconciled.run, reconciled.engine);
	});

export const skillsInspectWorkflowRun = authedSkills.inspectWorkflowRun
	.use(AUTHZ.tedisRead)
	.use(withRunFiguresWithheld)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const storedRun = await getSkillRunForEnvironment(
			context,
			input.runId,
			orgId,
		);
		if (!storedRun) {
			throw createError(ErrorCodes.NOT_FOUND, "Skill run not found");
		}
		requireWorkflowRunTedi(storedRun, input.tediId);
		const reconciled = await reconcileSkillRunWithEngine(
			context,
			orgId,
			storedRun as SkillRun,
			"skills.inspectWorkflowRun",
		);
		const run = reconciled.run;

		const [{ resolved, warnings }, evidence] = await Promise.all([
			resolveSkillRunArtifacts(context, run.id, input.includeArtifactContent),
			listWorkflowRunEpochEvidence(
				context.db,
				orgId,
				(run.executionEpoch ?? 0) > 0 || run.status === "failed"
					? [run.id]
					: [],
				context.env.SKILL_ARTIFACTS,
			),
		]);
		const parsed = parseSkillWorkflowRecords(resolved, {
			includeContent: input.includeArtifactContent,
		});
		const inspectionRecordLimit = 1_000;
		if (
			parsed.steps.length > inspectionRecordLimit ||
			parsed.toolCalls.length > inspectionRecordLimit
		) {
			warnings.push(
				`Structured inspection was truncated at ${inspectionRecordLimit} step/call records; use the paginated step and tool-call tools for deeper review.`,
			);
		}
		if (run.status !== "skipped" && run.workflowSource == null) {
			warnings.push(
				"This executed run has no pinned workflow source snapshot.",
			);
		}
		if (run.status !== "skipped" && run.skillDoc == null) {
			warnings.push("This executed run has no pinned SKILL.md snapshot.");
		}
		const runtimeVariants =
			parseSkillWorkflowRuntimeVariants(resolved).get(run.id) ?? [];
		if (runtimeVariants.some((variant) => variant.observation === "blocked")) {
			warnings.push(
				"Runtime drift was detected and blocked before tenant code resumed. Restart this workflow to enter a new execution epoch under the new runtime.",
			);
		} else if (
			runtimeVariants.some((variant) => variant.observation === "compatible")
		) {
			warnings.push(
				"A fresh immutable Loader resumed this execution epoch under the same certified execution-compatibility surface.",
			);
		} else if (
			new Set(runtimeVariants.map((variant) => variant.loaderConfigHash)).size >
			1
		) {
			warnings.push(
				"Multiple immutable Loader/runtime variants were observed across this run's epochs or replays; review revision.runtimeVariants before attributing behavior to one deploy.",
			);
		}

		const epochs = evidence.get(run.id);
		const previousEpochs = epochs?.previousEpochs.filter(
			(epoch) => epoch.executionEpoch < (run.executionEpoch ?? 0),
		);
		const failedStep =
			epochs?.executionEpoch === run.executionEpoch ? epochs?.failedStep : null;
		return {
			run: publicSkillRun(run, reconciled.engine),
			...(previousEpochs?.length ? { previousEpochs } : {}),
			...(failedStep ? { failedStep } : {}),
			revision: await skillWorkflowRevision(
				run,
				parseSkillWorkflowRuntimeProvenance(
					resolved.find(({ artifact }) => artifact.path === "manifest.json")
						?.content ?? null,
				),
				runtimeVariants,
			),
			workflowSource: input.includeSource ? run.workflowSource : undefined,
			skillDoc: input.includeSource ? run.skillDoc : undefined,
			artifacts: resolved.map(({ artifact }) =>
				summarizeSkillRunArtifact(artifact),
			),
			steps: parsed.steps.slice(0, inspectionRecordLimit),
			toolCalls: parsed.toolCalls.slice(0, inspectionRecordLimit),
			warnings,
		};
	});

export const skillsListWorkflowSteps = authedSkills.listWorkflowSteps
	.use(AUTHZ.tedisRead)
	.use(withRunFiguresWithheld)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const run = await getSkillRunForEnvironment(context, input.runId, orgId);
		if (!run) throw createError(ErrorCodes.NOT_FOUND, "Skill run not found");
		requireWorkflowRunTedi(run, input.tediId);
		const { resolved, truncated } = await resolveSkillRunArtifacts(
			context,
			run.id,
			false,
			true,
			input.limit,
			"steps",
			{
				offset: input.offset,
				stepName: input.name,
				stepKind: input.kind,
			},
		);
		let steps = parseSkillWorkflowRecords(resolved, {
			includeContent: input.includeContent,
		}).steps;
		if (input.name) steps = steps.filter((step) => step.name === input.name);
		if (input.kind) steps = steps.filter((step) => step.kind === input.kind);
		const projectionTruncated = truncated || steps.length > input.limit;
		return {
			steps: steps.slice(0, input.limit),
			truncated: projectionTruncated,
			nextOffset: projectionTruncated ? input.offset + input.limit : null,
		};
	});

export const skillsListWorkflowToolCalls = authedSkills.listWorkflowToolCalls
	.use(AUTHZ.tedisRead)
	.use(withRunFiguresWithheld)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const run = await getSkillRunForEnvironment(context, input.runId, orgId);
		if (!run) throw createError(ErrorCodes.NOT_FOUND, "Skill run not found");
		requireWorkflowRunTedi(run, input.tediId);
		const { resolved, truncated } = await resolveSkillRunArtifacts(
			context,
			run.id,
			false,
			true,
			input.limit,
			"calls",
			{
				offset: input.offset,
				stepName: input.stepName,
				attempt: input.attempt,
			},
		);
		let toolCalls = parseSkillWorkflowRecords(resolved, {
			includeContent: input.includeContent,
		}).toolCalls;
		if (input.stepName) {
			toolCalls = toolCalls.filter((call) => call.name === input.stepName);
		}
		if (input.attempt) {
			toolCalls = toolCalls.filter((call) => call.attempt === input.attempt);
		}
		const projectionTruncated = truncated || toolCalls.length > input.limit;
		return {
			toolCalls: toolCalls.slice(0, input.limit),
			truncated: projectionTruncated,
			nextOffset: projectionTruncated ? input.offset + input.limit : null,
		};
	});
