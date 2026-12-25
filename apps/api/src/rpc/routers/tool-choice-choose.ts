import { announceCommittedSupervisorChange } from "@tedix/db/core-store/work-change";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { listWorkItemAttempts } from "@tedix/db/queries/work-items/attempt-reads";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { insertRoutingDecision } from "@tedix/db/queries/routing-mode/decisions";
import type { RoutingDecisionDetail } from "@tedix/api-contract/schemas/routing-mode";
import { LaneExecutionPolicySchema } from "@tedix/api-contract/schemas/lane-execution";
import { resolveRoutingModeFor } from "./routing-mode-resolver";
import { resolveRoutingProfileFor } from "./routing-profile-resolver";
import type { RouteReason } from "@tedix/api-contract/schemas/work-tool-choice";
import { runnerRequirements } from "@tedix/api-contract/utils/runner-requirements";
import { taskDifficulty } from "@tedix/api-contract/utils/runner-task-difficulty";
import { requireOrgId } from "../org-scope";
import { withoutPrivateRoutingFigures } from "../orpc-authorization";
import { logStepTimings, readOs } from "./tool-choice-deadlines";
import { decideTool } from "./tool-choice-decide";

/**
 * Use measured outcomes when available and ask Clef for cold starts. The saved
 * decision keeps the figures; a runner signed in with billing access gets them.
 */
export const chooseTool = readOs.chooseTool
	.use(withoutPrivateRoutingFigures)
	.handler(async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const now = Date.now();
		const {
			workTitle,
			workVersion: storedVersion,
			workLabels,
			workIsCheck,
			profileProjectId,
			profileOwnerId,
			...routingMode
		} = await resolveRoutingModeFor(context.db, {
			organizationId,
			workItemId: input.workItemId,
			defaultOnSettingsError: true,
		});
		const workItemId =
			storedVersion === null ? null : (input.workItemId ?? null);
		const item = workItemId
			? await getWorkItemById(context.db, workItemId, organizationId)
			: undefined;
		const metadata = item?.metadata;
		const risk = workLabels?.risk ?? input.riskLevel;
		const routingRisk = metadata?.routingRisk;
		const workTier = taskDifficulty({
			risk:
				risk !== "high" &&
				risk !== "critical" &&
				(routingRisk === "low" ||
					routingRisk === "medium" ||
					routingRisk === "high")
					? routingRisk
					: risk,
			size: workItemId
				? typeof metadata?.size === "string"
					? metadata.size
					: undefined
				: input.size,
			complexity:
				typeof metadata?.complexity === "string"
					? metadata.complexity
					: undefined,
			tags: workItemId
				? Array.isArray(metadata?.tags)
					? metadata.tags.filter(
							(tag): tag is string => typeof tag === "string",
						)
					: []
				: input.tags,
		});
		const lanePolicy = LaneExecutionPolicySchema.safeParse(
			metadata?.laneExecution,
		).data;
		const requirements = item
			? runnerRequirements(item)
			: workItemId
				? null
				: [];
		const laneDropped: NonNullable<RoutingDecisionDetail["laneDropped"]> = [];
		const refused: RouteReason["refused"] = [];
		const [profiles, history] = await Promise.all([
			resolveRoutingProfileFor(
				context.db,
				organizationId,
				profileProjectId,
				profileOwnerId,
			),
			workItemId
				? listWorkItemAttempts(context.db, {
						orgId: organizationId,
						workItemId,
						limit: 1,
					})
				: null,
		]);
		const decideAt = Date.now();
		const {
			jev,
			featureEvidence: featureBasis,
			timings,
			...answer
		} = await decideTool(input, context, organizationId, now, {
			...profiles,
			workIsCheck,
			workItemId,
			workTier,
			firstAttempt: history?.data.length === 0,
			previous: input.shadow ? undefined : history?.data[0],
			escalationPrevious:
				history?.data[0]?.metadata.dispatchVersion === storedVersion
					? history?.data[0]
					: undefined,
			lanePolicy: lanePolicy ?? null,
			requiredCapabilities: requirements,
			laneDropped,
			refused,
		});
		timings.steps = { setup: decideAt - now, ...timings.steps };
		const recordAt = Date.now();
		const finish = <T>(result: T) => {
			timings.steps.record = Date.now() - recordAt;
			logStepTimings(timings, now, answer);
			return result;
		};
		if (input.shadow && !workItemId) return finish({ ...answer, routingMode });
		const workVersion = workItemId
			? (input.workVersion ?? storedVersion)
			: null;
		const decisionId = crypto.randomUUID();
		const reason = answer.reason;
		const detail: RoutingDecisionDetail = {
			selectedModel: answer.selectedModel ?? null,
			effort: answer.effort ?? null,
			chosenKey: answer.chosenKey ?? null,
			afterAttemptId: workItemId ? (input.afterAttemptId ?? null) : null,
			scoring: answer.scoring ?? null,
			shadow: input.shadow === true,
			workTier,
			probabilities: answer.probabilities,
			features: answer.features ?? null,
			...(featureBasis && { featureEvidence: featureBasis }),
			...(jev && { jev }),
			...(laneDropped.length > 0 && { laneDropped }),
			menu: input.tools.flatMap(({ executor }) => {
				const offered = answer.scoring?.choices.filter(
					(choice) => choice.tool === executor,
				);
				return offered?.length
					? [
							{
								executor,
								routes: offered.flatMap(({ model, effort }) =>
									model ? [{ model, effort }] : [],
								),
							},
						]
					: [];
			}),
		};
		try {
			const fingerprint = workItemId
				? await sha256Hex(
						JSON.stringify([
							routingMode,
							answer.decider,
							answer.model,
							answer.status,
							answer.executor,
							reason,
							detail,
						]),
					)
				: null;
			await insertRoutingDecision(context.db, {
				id: decisionId,
				organizationId,
				workItemId,
				workTitle: workTitle ?? input.title.slice(0, 200),
				workVersion,
				decider: answer.decider,
				detail,
				fingerprint,
				mode: routingMode.mode,
				modeSource: routingMode.source,
				status: answer.status,
				executor: answer.executor,
				likelihood: answer.executor
					? (answer.selectionConfidence ??
						answer.probabilities?.[answer.executor] ??
						answer.confidence)
					: null,
				offered: jev
					? [...new Set(jev.shortlist.map((route) => route.executor))]
					: [...new Set(answer.scoring?.choices.map((route) => route.tool))],
				model: answer.model,
				latencyMs: answer.latencyMs,
				reason,
				createdAt: new Date(now).toISOString(),
			});
			announceCommittedSupervisorChange(organizationId);
			return finish({ ...answer, decisionId, routingMode });
		} catch (error) {
			if (workItemId) throw finish(error);
			console.warn(
				"routing decision not recorded",
				safeExceptionTopology(error),
			);
			return finish({ ...answer, routingMode });
		}
	});
