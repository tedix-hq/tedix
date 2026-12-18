import { listWorkflowRunEpochEvidence } from "@tedix/db/queries/skill-run-epochs";
import {
	listSkillRunsForOrg,
	listSkillRunsForSkill,
	listSkillRunsForTedi,
	listSkillWorkflowRetryCandidateRuns,
	type SkillRunSummaryRow,
} from "@tedix/db/queries/skill-runs/list";
import { getSkillRun } from "@tedix/db/queries/skill-runs/reports";
import type { SkillRun } from "@tedix/db/schema/cognitive";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { AUTHZ } from "../../orpc-authorization";
import { withOrg } from "../../org-scope";
import { authedSkills } from "../cognitive-shared";
import { reconcileSkillRunWithEngine } from "./run-reconciliation";

function compactSkillRun(run: SkillRunSummaryRow) {
	// SkillRunSummaryRow carries capabilityManifest for internal consumers
	// (reliability expected-outcome policy) — it is NOT part of the
	// SkillRunSummary wire contract (params is, for "Run again"). This router skips oRPC output
	// validation, and the MCP edge validates structuredContent strictly
	// (additionalProperties: false), so leaking extra keys fails every
	// aggregate run_workflow_history call outright. Destructure them out.
	const { capabilityManifest: _capabilityManifest, ...summary } = run;
	return {
		...summary,
		hasResult: Boolean(run.hasResult),
		hasError: Boolean(run.hasError),
	};
}

export const skillsRunWorkflowHistory = authedSkills.runWorkflowHistory
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;

		const filters = {
			status: input.status,
			...(input.status === "failed" || input.status === "completed"
				? { matchPreviousEpochs: true }
				: {}),
			skillTag: input.skillTag,
			trigger: input.trigger,
			skillRevision: input.skillRevision,
			startedAfter: input.startedAfter,
		};
		let runs: SkillRunSummaryRow[];
		if (input.tediId) {
			runs = await listSkillRunsForTedi(
				context.db,
				orgId,
				input.tediId,
				context.env.ENVIRONMENT,
				{
					limit: input.limit,
					...(input.offset ? { offset: input.offset } : {}),
					...(input.reconcile === false ? { metadataOnly: true } : {}),
					...filters,
					skillId: input.skillId,
				},
			);
		} else if (input.skillId) {
			runs = await listSkillRunsForSkill(
				context.db,
				orgId,
				input.skillId,
				context.env.ENVIRONMENT,
				{
					limit: input.limit,
					...(input.offset ? { offset: input.offset } : {}),
					...(input.reconcile === false ? { metadataOnly: true } : {}),
					...filters,
				},
			);
		} else {
			// No filter — org-wide fleet view of recent runs across every tedi
			// and skill. Summary rows carry skillSlug/skillRevision, so the list
			// is self-describing for operators.
			runs = await listSkillRunsForOrg(
				context.db,
				orgId,
				context.env.ENVIRONMENT,
				{
					limit: input.limit,
					...(input.offset ? { offset: input.offset } : {}),
					...(input.reconcile === false ? { metadataOnly: true } : {}),
					...filters,
				},
			);
		}

		// Reconcile-on-list: without this, rows only advance when someone polls
		// runWorkflowStatus for that specific run, so unattended (cron) dispatches
		// stay "running" in every list forever. A crash-window restart can retain
		// the prior terminal projection while restartRequestedAt is open, so it is
		// repairable here too. Bounded to the most recent eligible rows per request;
		// repaired rows drop out of the bound on the next read.
		const repairable = (input.reconcile ? runs : [])
			.filter(
				(row) =>
					["queued", "running", "paused"].includes(row.status) ||
					row.restartRequestedAt != null,
			)
			.slice(0, 5);
		await Promise.all(
			repairable.map(async (row) => {
				try {
					const full = await getSkillRun(
						context.db,
						row.id,
						orgId,
						context.env.ENVIRONMENT,
					);
					if (!full) return;
					const { run: refreshed } = await reconcileSkillRunWithEngine(
						context,
						orgId,
						full as SkillRun,
						"skills.runWorkflowHistory",
					);
					row.status = refreshed.status;
					row.executionEpoch = refreshed.executionEpoch ?? row.executionEpoch;
					row.restartRequestedAt = refreshed.restartRequestedAt ?? null;
					row.workflowRetiredAt = refreshed.workflowRetiredAt ?? null;
					row.completedAt = refreshed.completedAt ?? null;
					row.pausedAt = refreshed.pausedAt ?? null;
					row.startedAt = refreshed.startedAt ?? null;
					row.lastReconciledAt = refreshed.lastReconciledAt ?? null;
					row.errorPreview = refreshed.error?.slice(0, 400) ?? null;
					row.hasResult =
						!refreshed.workflowRetiredAt && refreshed.result != null;
					row.hasError = refreshed.error != null;
				} catch (error) {
					console.warn(
						`[skills.runWorkflowHistory] reconcile failed for ${row.id}`,
						{ exception: safeExceptionTopology(error) },
					);
				}
			}),
		);

		const evidence = await listWorkflowRunEpochEvidence(
			context.db,
			orgId,
			runs
				.filter((run) => run.executionEpoch > 0 || run.status === "failed")
				.map((run) => run.id),
			context.env.SKILL_ARTIFACTS,
		);
		return {
			runs: runs.flatMap((run) => {
				const epochs = evidence.get(run.id);
				const previousEpochs = epochs?.previousEpochs
					.filter((epoch) => epoch.executionEpoch < run.executionEpoch)
					.map((epoch) => ({
						...epoch,
						error: epoch.error?.slice(0, 400) ?? null,
					}));
				if (
					input.status &&
					run.status !== input.status &&
					!previousEpochs?.some((epoch) => epoch.status === input.status)
				)
					return [];
				const failedStep =
					epochs?.executionEpoch === run.executionEpoch
						? epochs.failedStep
						: null;
				return [
					{
						...compactSkillRun(run),
						...(previousEpochs?.length ? { previousEpochs } : {}),
						...(failedStep ? { failedStep } : {}),
					},
				];
			}),
		};
	});

export const skillsListWorkflowRetryCandidates =
	authedSkills.listWorkflowRetryCandidates
		.use(AUTHZ.tedisRead)
		.use(withOrg)
		.handler(async ({ input, context }) => {
			const orgId = context.organizationId;
			const rows = await listSkillWorkflowRetryCandidateRuns(
				context.db,
				orgId,
				context.env.ENVIRONMENT,
				input.limit,
			);
			const candidates = await Promise.all(
				rows.map(async (row) => {
					const stored = await getSkillRun(
						context.db,
						row.id,
						orgId,
						context.env.ENVIRONMENT,
					);
					if (
						!stored ||
						stored.workflowRetiredAt ||
						stored.restartRequestedAt
					) {
						return null;
					}
					try {
						const { run } = await reconcileSkillRunWithEngine(
							context,
							orgId,
							stored as SkillRun,
							"skills.listWorkflowRetryCandidates",
						);
						if (
							run.status !== "failed" ||
							run.workflowRetiredAt ||
							run.restartRequestedAt
						) {
							return null;
						}
						const executionEpoch = run.executionEpoch ?? 0;
						return {
							runId: run.id,
							tediId: run.tediId,
							skillId: run.skillId,
							skillSlug: row.skillSlug ?? null,
							status: "failed" as const,
							executionEpoch,
							restartId: `activity:${run.id}:${executionEpoch}`,
							failedAt: run.completedAt ?? null,
							error: run.error ?? null,
						};
					} catch (error) {
						console.warn(
							`[skills.listWorkflowRetryCandidates] reconcile failed for ${row.id}`,
							{ exception: safeExceptionTopology(error) },
						);
						return null;
					}
				}),
			);
			return {
				candidates: candidates.filter((candidate) => candidate !== null),
			};
		});
