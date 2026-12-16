import { AUTHZ } from "../../orpc-authorization";
import { ErrorCodes, createError } from "../../orpc";
import {
	ProvisioningHttpError,
	getAgentDiagnostics,
} from "@tedix/provisioning";
import { type TediRuntimeStatus } from "@tedix/api-contract/schemas/cognitive-runtime";
import { type TediLivenessVerdict } from "@tedix/api-contract/schemas/cognitive-runtime-enums";
import { listTediRuntimeEventsForRouter } from "@tedix/db/queries/tedi-runtime-events";
import { getProvisioningConfig } from "../tedis/helpers";
import {
	authed,
	healthForIsolateTedi,
	nowIso,
	requireTediAccess,
} from "./events-policy";
import { normalizeRuntimeEvent } from "./runtime-event-normalize";

export const getStatusRoute = authed.getStatus
	.use(AUTHZ.tedisRead)
	.handler(async ({ context, input }) => {
		const tedi = await requireTediAccess(context, input.tediId);
		const latestHealthEvent = await listTediRuntimeEventsForRouter(context.db, {
			organizationId: tedi.organizationId,
			tediId: input.tediId,
			kind: "runtime.health_changed",
			order: "desc",
			limit: 1,
		});
		const checkedAt = nowIso();
		const backend = "cloudflare-agents" as const;
		const health = healthForIsolateTedi(tedi);
		let agentDiagnostics: Record<string, unknown> | null = null;
		let agentDiagnosticsError: string | null = null;
		{
			const diagProvConfig = getProvisioningConfig(tedi, context.env);
			if (!diagProvConfig) {
				agentDiagnosticsError = "Tedi runtime route is not configured";
			} else {
				try {
					agentDiagnostics = (await getAgentDiagnostics(
						diagProvConfig,
					)) as Record<string, unknown>;
				} catch (error) {
					agentDiagnosticsError =
						error instanceof Error ? error.message : String(error);
				}
			}
		}
		const agentArtifactsDiagnostics =
			agentDiagnostics &&
			"artifacts" in agentDiagnostics &&
			agentDiagnostics.artifacts !== undefined
				? agentDiagnostics.artifacts
				: null;
		const agentMetadata = {
			agentDiagnostics,
			artifacts: agentArtifactsDiagnostics,
			...(agentDiagnosticsError
				? {
						agentDiagnosticsError,
					}
				: {}),
		};

		// T1.4 liveness derivation — uses the attempt marker written by do.ts
		// runLlmRound into DO storage and exposed via /__admin/agent-diag.
		// `alive`: attempt marker present AND lastChunkAt fresh (< FRESH_MS).
		// `maybe-alive`: no fresh chunk marker but tedi.lastActivityAt is recent.
		// `absent`: neither signal is fresh.
		// Only meaningful for isolate tedis (agent-diag is isolate-only).
		const FRESH_MS = 90_000; // above LLM_ROUND_IDLE_TIMEOUT_MS ceiling
		const attempt =
			agentDiagnostics != null &&
			typeof agentDiagnostics === "object" &&
			"attempt" in agentDiagnostics
				? (
						agentDiagnostics as {
							attempt?: unknown;
						}
					).attempt
				: null;
		const lastChunkAtMs =
			attempt != null &&
			typeof attempt === "object" &&
			"lastChunkAt" in attempt &&
			typeof (
				attempt as {
					lastChunkAt?: unknown;
				}
			).lastChunkAt === "string"
				? Date.parse(
						(
							attempt as {
								lastChunkAt: string;
							}
						).lastChunkAt,
					)
				: Number.NaN;
		const lastActivityMs = tedi.lastActivityAt
			? Date.parse(tedi.lastActivityAt)
			: Number.NaN;
		const nowMs = Date.now();
		const livenessVerdict: TediLivenessVerdict =
			Number.isFinite(lastChunkAtMs) && nowMs - lastChunkAtMs < FRESH_MS
				? "alive"
				: Number.isFinite(lastActivityMs) && nowMs - lastActivityMs < FRESH_MS
					? "maybe-alive"
					: "absent";
		const status: TediRuntimeStatus = {
			tediId: input.tediId,
			backend,
			health,
			canonical: {
				health,
				lastActivityAt: tedi.lastActivityAt ?? null,
				lastHeartbeatAt: tedi.lastHeartbeatAt ?? tedi.lastSeenAt ?? null,
				checkedAt,
			},
			lastActivityAt: tedi.lastActivityAt ?? null,
			lastHeartbeatAt: tedi.lastHeartbeatAt ?? tedi.lastSeenAt ?? null,
			checkedAt,
			livenessVerdict,
			backendDiagnostics: {
				backend,
				kind: "adapter",
				health,
				state: tedi.runtimeState ?? tedi.status ?? null,
				metadata: {
					tediStatus: tedi.status,
					runtimeState: tedi.runtimeState,
					runtimeStatus: tedi.runtimeStatus,
					latestHealthEvent: latestHealthEvent[0]
						? normalizeRuntimeEvent(latestHealthEvent[0])
						: null,
					...agentMetadata,
				},
				checkedAt,
				livenessVerdict,
			},
			diagnostics: {
				tediStatus: tedi.status,
				runtimeState: tedi.runtimeState,
				runtimeStatus: tedi.runtimeStatus,
				latestHealthEvent: latestHealthEvent[0]
					? normalizeRuntimeEvent(latestHealthEvent[0])
					: null,
				...agentMetadata,
			},
		};
		return {
			status,
		};
	});

export const getStabilityRoute = authed.getStability
	.use(AUTHZ.tedisRead)
	.handler(async ({ context, input }) => {
		const tedi = await requireTediAccess(context, input.tediId);
		const provConfig = getProvisioningConfig(tedi, context.env);
		if (!provConfig) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Tedi runtime route is not configured",
			);
		}
		const checkedAt = nowIso();
		let diagnostics: Record<string, unknown> = {};
		try {
			diagnostics = await getAgentDiagnostics(provConfig);
		} catch (error) {
			if (error instanceof ProvisioningHttpError) {
				throw createError(
					ErrorCodes.INTERNAL_SERVER_ERROR,
					`Runtime stability probe failed: ${error.message}`,
				);
			}
			throw error;
		}
		return {
			stability: {
				tediId: input.tediId,
				backend: "cloudflare-agents" as const,
				checkedAt,
				tasks: {
					queue: diagnostics.queue,
					schedules: diagnostics.schedules,
					state: diagnostics.state,
				},
				raw: {
					source: "agent-diagnostics",
					...diagnostics,
				},
			},
		};
	});
