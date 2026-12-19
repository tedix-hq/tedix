import type { TediRuntimeEventRow } from "@tedix/db/queries/kernel-runtime-events/tedi-reads";
import { describe, expect, it } from "vite-plus/test";
import {
	homeRunTraceRequiresSynthesis,
	homeRunTraceWakeIsPending,
} from "./home-run-trace";
import {
	homeRunTraceBranchEvidence,
	homeRunTraceBranchRefs,
} from "./home-run-trace-branches";
import {
	homeRunAuditTimeBounds,
	homeRunTraceLatency,
} from "./home-run-trace-latency";
import {
	synthesisChildRunIds,
	synthesisEventBelongsToHomeRun,
} from "./home-run-trace-readers";

const child = {
	delegatedTediId: "tedi-cto",
	childRunId: "child-cto",
	workItemId: "wi-cto",
};

function runRow() {
	return {
		id: "home-1",
		organizationId: "org-1",
		conversationId: "home:main",
		status: "completed" as const,
		inputMessageId: null,
		outputMessageId: null,
		delegatedTediId: child.delegatedTediId,
		childRunId: child.childRunId,
		childConversationId: null,
		progressValue: 100,
		progressLabel: "Complete",
		progressDetail: null,
		latestEventKind: "run.completed" as const,
		latestEventAt: "2026-07-12T12:00:00.000Z",
		preview: null,
		runtimeBackend: "custom" as const,
		runtimeExternalId: null,
		runtimeExternalUrl: null,
		runtimeMetadata: null,
		metadata: {
			workItemId: child.workItemId,
			homePlan: {
				assignments: [
					{
						ownerTediId: child.delegatedTediId,
						childRunId: child.childRunId,
						workItemId: child.workItemId,
					},
					{
						ownerTediId: "tedi-cpo",
						childRunId: "child-cpo",
						workItemId: "wi-cpo",
					},
				],
			},
		},
		startedAt: "2026-07-12T11:59:00.000Z",
		completedAt: "2026-07-12T12:00:00.000Z",
		createdAt: "2026-07-12T11:59:00.000Z",
		updatedAt: "2026-07-12T12:00:00.000Z",
	};
}

describe("home run trace convergence", () => {
	it("lets an operator cancel without waiting for a wake or synthesis", () => {
		const status = "canceled";
		expect(homeRunTraceRequiresSynthesis({ branchCount: 1, status })).toBe(
			false,
		);
		expect(
			homeRunTraceWakeIsPending({ ackedAt: null, parentStatus: status }),
		).toBe(false);
	});

	it("requires synthesis when a delegated branch finishes or fails", () => {
		for (const status of ["completed", "failed"]) {
			expect(homeRunTraceRequiresSynthesis({ branchCount: 1, status })).toBe(
				true,
			);
		}
		expect(
			homeRunTraceRequiresSynthesis({ branchCount: 0, status: "completed" }),
		).toBe(false);
	});

	it("deduplicates the direct child while retaining every plan assignment", () => {
		expect(homeRunTraceBranchRefs(runRow())).toEqual([
			child,
			{
				delegatedTediId: "tedi-cpo",
				childRunId: "child-cpo",
				workItemId: "wi-cpo",
			},
		]);
	});

	it("classifies tool, workstation, artifact, final-message, and terminal refs", () => {
		const childRecord = {
			conversationId: "agent:main",
			organizationId: "org-1",
			runId: child.childRunId,
			tediId: child.delegatedTediId,
			messageId: null,
			createdAt: "2026-07-12T12:02:00.000Z",
		};
		function event(
			id: string,
			kind: TediRuntimeEventRow["kind"],
			payload: TediRuntimeEventRow["payload"] = null,
		): TediRuntimeEventRow {
			return {
				...childRecord,
				id,
				kind,
				payload,
				approvalRequestId: null,
				artifactId: null,
				runtimeBackend: "cloudflare-agents",
				runtimeExternalId: null,
				runtimeExternalUrl: null,
				runtimeMetadata: null,
				sequence: null,
				toolCallId: null,
				delta: null,
			};
		}
		const branch = homeRunTraceBranchEvidence({
			ref: child,
			rows: {
				observedRunIds: [child.childRunId],
				eventRows: [
					event("run-terminal", "run.completed"),
					event("final-message", "message.completed"),
					event("workstation-egress", "workstation.egress.allow"),
					event("workstation-process-artifact", "artifact.created", {
						artifact: {
							metadata: { eventType: "workstation.process.completed" },
						},
					}),
					event("tool-completed", "tool.completed"),
				],
				artifactRows: [
					{
						...childRecord,
						id: "artifact-1",
						kind: "document",
						name: "proof",
						mimeType: "text/plain",
						uri: null,
						sizeBytes: 5,
						metadata: null,
					},
				],
			},
		});

		expect(branch).toMatchObject({
			toolEventIds: ["tool-completed"],
			workstationEventIds: [
				"workstation-egress",
				"workstation-process-artifact",
			],
			artifactIds: ["artifact-1"],
			finalMessageEventId: "final-message",
			terminalEventId: "run-terminal",
		});
	});

	it("reports unavailable latency honestly instead of manufacturing zeroes", () => {
		expect(
			homeRunTraceLatency({
				createdAt: "not-a-date",
				completedAt: null,
				wakeReceipts: [{ queuedAt: "2026-07-12T12:00:00Z", ackedAt: null }],
				synthesis: [],
			}),
		).toEqual({
			parentElapsedMs: null,
			maxWakeQueueMs: null,
			finalWakeToSynthesisMs: null,
		});
	});

	it("keeps audit bounds when stored run timestamps are skewed or unparseable", () => {
		const assembledAt = "2026-07-12T12:00:00.000Z";
		// Unfinished child created 3 s after assembledAt; a corrupt row is skipped.
		expect(
			homeRunAuditTimeBounds(
				[
					{ createdAt: "2026-07-12T11:59:00.000Z", completedAt: null },
					{ createdAt: "2026-07-12T12:00:03.000Z", completedAt: null },
					{ createdAt: "not-a-date", completedAt: null },
				],
				assembledAt,
			),
		).toEqual({
			from: new Date("2026-07-12T11:58:00.000Z"),
			to: new Date("2026-07-12T12:01:03.000Z"),
		});
		expect(
			homeRunAuditTimeBounds(
				[{ createdAt: "not-a-date", completedAt: null }],
				assembledAt,
			),
		).toBeNull();
	});

	it("uses plan branch provenance before falling back to a direct child", () => {
		const childRunId = "direct-child";
		expect(
			synthesisChildRunIds({
				payload: {
					metadata: {
						childRunId,
						branchRunIds: ["plan-child", "plan-child", "optional-child"],
					},
				},
			}),
		).toEqual(["plan-child", "optional-child"]);
		expect(
			synthesisChildRunIds({ payload: { metadata: { childRunId } } }),
		).toEqual([childRunId]);
	});

	it("keeps plan synthesis on its own run and permits direct-delegation joins", () => {
		const homeRunId = "home-plan-a";
		const eventRunId = "home-plan-b";
		expect(
			synthesisEventBelongsToHomeRun({
				eventRunId,
				homeRunId,
				hasHomePlan: true,
			}),
		).toBe(false);
		expect(
			synthesisEventBelongsToHomeRun({
				eventRunId: homeRunId,
				homeRunId,
				hasHomePlan: true,
			}),
		).toBe(true);
		expect(
			synthesisEventBelongsToHomeRun({
				eventRunId,
				homeRunId,
				hasHomePlan: false,
			}),
		).toBe(true);
	});
});
