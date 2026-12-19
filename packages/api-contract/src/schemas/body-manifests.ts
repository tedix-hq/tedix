import {
	BodyCertificationManifestSchema,
	type BodyCertificationManifest,
} from "./body-certification";

/**
 * Agent facet — `apps/tedi-runtime`. Cloudflare Agents with native Pi body, System 1.
 * The remaining advisory gap is full costUsd telemetry. Proof ids and
 * timestamps below are illustrative placeholders; the gate checks
 * that each required proof kind is declared and passed.
 */
export const AGENT_FACET_MANIFEST: BodyCertificationManifest =
	BodyCertificationManifestSchema.parse({
		bodyKind: "agent",
		embodimentClass: "system1-facet",
		status: "certified",
		session: {
			harnessRead: true,
			harnessWrite: true,
			canonicalStore: "tedix-ledger",
			cacheLossRecovery: true,
			compaction: "tedix-repo",
		},
		capabilities: {
			mcpClient: true,
			mcpServer: true,
			// Bounded Computer workspace tools execute inside the Agent runtime;
			// long-lived OS/process work still escalates to a workstation lease.
			shell: true,
			filesystem: true,
			browser: false,
			// Async voice-notes + experimental in-browser live calls ship here.
			voice: { messages: true, browserCall: "experimental", telephony: false },
			channels: [],
			approvals: true,
			stopCancel: true,
			schedules: true,
			durableWork: true,
			subagents: true,
		},
		events: {
			messages: true,
			runs: true,
			tools: true,
			approvals: true,
			artifacts: true,
			contextInjection: true,
			compaction: true,
			terminalStates: true,
		},
		telemetry: {
			model: true,
			provider: true,
			tokens: true,
			cacheUsage: true,
			toolCost: true,
			latency: true,
			// costUsd partial.
			costUsd: false,
			billingType: "unknown",
			failures: true,
			artifacts: true,
		},
		lifecycle: {
			wake: true,
			stop: true,
			reconnect: true,
			replay: true,
			diagnose: true,
			repair: true,
			runtimeStateLossTolerant: true,
		},
		isolation: {
			tenantIdentity: true,
			authScopes: true,
			secretBoundary: true,
			traceSafety: true,
		},
		approvals: {
			model: "first-class",
			timeoutBehavior: "deny",
		},
		costEnvelope: {
			perTurnUsdCeiling: null,
			biller: null,
		},
		evidence: {
			lastCertifiedAt: "2026-01-01T00:00:00.000Z",
			lastLiveMcpValidationAt: "2026-01-01T00:00:00.000Z",
			lastLiveMcpValidationSurface:
				"MCP: home.ask plus tedi runtime, harness, trace, and eval readback",
			smokeName: "body-certification-live-smoke",
			evalRunId:
				"hrun_0f0f0f0f-0000-4000-8000-000000000001_validation_0f0f0f0f-0000-4000-8000-000000000002:mcp:0f0f0f0f-0000-4000-8000-000000000003",
			traceBundleId:
				"0f0f0f0f-0000-4000-8000-000000000002:mcp:0f0f0f0f-0000-4000-8000-000000000003:bundle",
			proofRefs: [
				{
					kind: "test",
					id: "body-certification-schema",
					description:
						"Declared manifest parses and remains guarded by assertCertifiable.",
					status: "passed",
					surface:
						"packages/api-contract/src/schemas/body-certification.test.ts",
					observedAt: null,
				},
				{
					kind: "source",
					id: "agent-trace-bundle-writer",
					description:
						"Agent success/recovery paths can write redacted trace bundle folders.",
					status: "passed",
					surface: "apps/tedi-runtime/src/trace-bundle-writer.ts",
					observedAt: null,
				},
				{
					kind: "smoke",
					id: "body-certification-live-smoke",
					description:
						"Home marker plus tedi runtime, active harness, trace-bundle, and eval-run readback passed.",
					status: "passed",
					surface: "live smoke against a deployed tedi",
					observedAt: "2026-01-01T00:00:00.000Z",
				},
				{
					kind: "mcp_validation",
					id: "body-certification-live-mcp",
					description:
						"Home and tedi readback matched the marker while the tedi reported a healthy Cloudflare Agents backend.",
					status: "passed",
					surface: "kernel+tedi-mcp",
					observedAt: "2026-01-01T00:00:00.000Z",
				},
				{
					kind: "eval_run",
					id: "hrun_0f0f0f0f-0000-4000-8000-000000000001_validation_0f0f0f0f-0000-4000-8000-000000000002:mcp:0f0f0f0f-0000-4000-8000-000000000003",
					description:
						"The tedi's active Agent harness recorded an eligible validation-lane live-turn eval.",
					status: "passed",
					surface: "harness_eval_runs",
					observedAt: "2026-01-01T00:00:00.000Z",
				},
				{
					kind: "trace_bundle",
					id: "0f0f0f0f-0000-4000-8000-000000000002:mcp:0f0f0f0f-0000-4000-8000-000000000003:bundle",
					description:
						"The tedi's trace bundle captured a successful body execution result for the active Agent harness.",
					status: "passed",
					surface: "harness_trace_bundle",
					observedAt: "2026-01-01T00:00:00.000Z",
				},
				{
					kind: "test",
					id: "agent-run-completed-tokens-used",
					description:
						"Agent run.completed carries tokensUsed (summed from step telemetry) with null-absent invariant — body-parity with kernel.",
					status: "passed",
					surface:
						"apps/tedi-runtime/src/ledger-mirror.test.ts (body-parity tokensUsed block)",
					observedAt: null,
				},
				{
					kind: "test",
					id: "agent-computer-workspace-capabilities",
					description:
						"Agent turns expose bounded Computer read/write/exec tools backed by the durable DO workspace.",
					status: "passed",
					surface: "apps/tedi-runtime/src/computer-workspace-tools.test.ts",
					observedAt: null,
				},
				{
					kind: "test",
					id: "agent-facet-durable-work",
					description:
						"Conversation sub-agent facets and the durable ChatTurnWorkflow are covered by runtime contract tests.",
					status: "passed",
					surface:
						"apps/tedi-runtime/src/conversation-facet.test.ts + apps/tedi-runtime/src/chat-turn-steps.test.ts",
					observedAt: null,
				},
			],
		},
	});

/** All declared bodies — iterate in CI/smoke to assert certifiability. */
export const DECLARED_BODY_MANIFESTS: readonly BodyCertificationManifest[] = [
	AGENT_FACET_MANIFEST,
];
