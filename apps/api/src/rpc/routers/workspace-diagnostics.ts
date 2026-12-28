import { agentTurnTriageContractRouter } from "./agent-turn-triage";
import { analyticsContractRouter } from "./analytics";
import { listRunnerThroughput } from "./runner-throughput";
import { flywheelHealthContractRouter } from "./flywheel-health";
import { growthSnapshotsContractRouter } from "./growth-snapshots";
import { mcpHealthContractRouter } from "./mcp-health";
import { tenantBehavioralEvalsContractRouter } from "./tenant-behavioral-evals";
import { call } from "@orpc/server";
import { DiagnosticsRequestSchema } from "@tedix/api-contract/schemas/workspace-diagnostics";
import type { BaseContext } from "../orpc";
import { privateWorkspaceContext } from "./private-workspace-context";
export async function readWorkspaceDiagnostics(
	env: CloudflareEnv,
	input: unknown,
	waitUntil: NonNullable<BaseContext["waitUntil"]>,
) {
	const request = DiagnosticsRequestSchema.parse(input);
	const { context, organizationId } = await privateWorkspaceContext(
		env,
		request,
		waitUntil,
	);
	const { read } = request;
	switch (read.action) {
		case "getAppSummary": {
			return call(analyticsContractRouter.getAppSummary, read.filters, {
				context,
				path: ["analytics", "getAppSummary"],
			});
		}
		case "getAppFreshness": {
			return call(analyticsContractRouter.getAppFreshness, read.filters, {
				context,
				path: ["analytics", "getAppFreshness"],
			});
		}
		case "listToolMetrics": {
			return call(
				analyticsContractRouter.getAppToolBreakdown,
				{ ...read.filters, limit: 25 },
				{ context, path: ["analytics", "getAppToolBreakdown"] },
			);
		}
		case "getAppTimeSeries": {
			return call(
				analyticsContractRouter.getAppTimeSeries,
				{ ...read.filters, granularity: "day" },
				{ context, path: ["analytics", "getAppTimeSeries"] },
			);
		}
		case "getValidationHealth": {
			return call(
				analyticsContractRouter.getExternalAgentValidationSlo,
				read.filters,
				{ context, path: ["analytics", "getExternalAgentValidationSlo"] },
			);
		}
		case "getWidgetHealth": {
			return call(
				analyticsContractRouter.getWidgetLifecycleHealth,
				read.filters,
				{ context, path: ["analytics", "getWidgetLifecycleHealth"] },
			);
		}
		case "getCaptureHealth": {
			return call(
				agentTurnTriageContractRouter.getCaptureHealth,
				read.filters,
				{ context, path: ["agentTurnTriage", "getCaptureHealth"] },
			);
		}
		case "getReplyDraftAcceptance": {
			return call(
				agentTurnTriageContractRouter.getReplyDraftAcceptance,
				read.filters,
				{ context, path: ["agentTurnTriage", "getReplyDraftAcceptance"] },
			);
		}
		case "getLessonEffectiveness": {
			return call(
				agentTurnTriageContractRouter.getLessonEffectiveness,
				read.filters,
				{ context, path: ["agentTurnTriage", "getLessonEffectiveness"] },
			);
		}
		case "getRunnerThroughput": {
			return call(listRunnerThroughput, read.filters, {
				context,
				path: ["dispatcherHealth", "listRunnerThroughput"],
			});
		}
		case "getFactLifecycle": {
			return call(flywheelHealthContractRouter.factLifecycle, read.filters, {
				context,
				path: ["flywheelHealth", "factLifecycle"],
			});
		}
		case "getProducerQuality": {
			return call(flywheelHealthContractRouter.producerQuality, read.filters, {
				context,
				path: ["flywheelHealth", "producerQuality"],
			});
		}
		case "listGrowthSnapshots": {
			return call(
				growthSnapshotsContractRouter.list,
				{ ...read.filters, limit: 12, offset: 0 },
				{ context, path: ["growthSnapshots", "list"] },
			);
		}
		case "listEvaluations": {
			return call(
				tenantBehavioralEvalsContractRouter.list,
				{ organizationId, limit: 25 },
				{ context, path: ["tenantBehavioralEvals", "list"] },
			);
		}
		case "listEvaluationRuns": {
			const result = await call(
				tenantBehavioralEvalsContractRouter.listRuns,
				{ organizationId, ...read.filters, limit: 25 },
				{ context, path: ["tenantBehavioralEvals", "listRuns"] },
			);
			return result.map(({ id, definitionId, tediId, status }) => ({
				id,
				definitionId,
				tediId,
				status,
			}));
		}
		case "getEvaluationRun": {
			const result = await call(
				tenantBehavioralEvalsContractRouter.getRun,
				{ organizationId, ...read.filters },
				{ context, path: ["tenantBehavioralEvals", "getRun"] },
			);
			return {
				id: result.run.id,
				status: result.run.status,
				cases: result.caseRuns.map(({ caseId, status }) => ({
					caseId,
					status,
				})),
			};
		}
		case "checkMcpHealth": {
			const result = await call(
				mcpHealthContractRouter.run,
				{ ...read.filters, authStrategy: "none" },
				{ context, path: ["mcpHealth", "run"] },
			);
			const {
				status,
				allPassed,
				passCount,
				failCount,
				totalDurationMs,
				toolCount,
			} = result;
			return {
				status,
				allPassed,
				passCount,
				failCount,
				totalDurationMs,
				toolCount,
			};
		}
	}
}
