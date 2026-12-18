import { AUTHZ } from "../../orpc-authorization";
import { ErrorCodes, createError } from "../../orpc";
import { ProvisioningHttpError, cancelRuntimeTurn } from "@tedix/provisioning";
import { getProvisioningConfig } from "../tedis/helpers";
import { requestRunAbort } from "../../../kernel/runtime-submission-bridge";
import { authed, insertRuntimeEvent, requireTediAccess } from "./events-policy";

export const stopRunRoute = authed.stopRun
	.use(AUTHZ.tedisWrite)
	.handler(async ({ context, input }) => {
		const tedi = await requireTediAccess(context, input.tediId);
		const provConfig = getProvisioningConfig(tedi, context.env);
		if (!provConfig) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Tedi runtime route is not configured",
			);
		}

		// The run is a CHAT_TURN_WORKFLOW instance on the Agent runtime. Terminate
		// the durable Workflow instance directly via `/hooks/cancel-turn` on the
		// tedi-runtime Worker — fail-soft: an already-terminal or missing instance
		// is treated as success (the child has already settled).
		//
		// clientRequestId is the 3rd colon-delimited segment of the runId:
		// buildRuntimeRunId produces `{tediId}:mcp:{sanitizeTurnKey(clientRequestId)}`
		// where tediId is a hyphen-only UUID (no colons) and the surface is "mcp".
		const turnKey = input.runId.split(":")[2] ?? input.runId;
		// Durable abort intent BEFORE the runtime RPC: a
		// runtime-unreachable cancel used to be lost with the throw below — the
		// stamp survives it, and recovery honors it (abort beats requeue/lease).
		// Fail-soft: never blocks the cancel.
		await requestRunAbort(context.db, {
			runId: input.runId,
			organizationId: tedi.organizationId,
			reason: input.reason ?? null,
		});
		let cancelResult: {
			success: boolean;
			detail?: string;
			error?: string;
		};
		try {
			cancelResult = await cancelRuntimeTurn(provConfig, {
				clientRequestId: turnKey,
				runId: input.runId,
			});
		} catch (error) {
			if (error instanceof ProvisioningHttpError) {
				if (error.status === 400) {
					throw createError(ErrorCodes.BAD_REQUEST, error.message, error);
				}
				throw createError(
					ErrorCodes.SERVICE_UNAVAILABLE,
					`Tedi runtime is unavailable (status ${error.status}); retry later.`,
					error,
				);
			}
			throw error;
		}
		if (!cancelResult.success) {
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				cancelResult.error ?? "Tedi runtime rejected cancel request",
			);
		}
		const event = await insertRuntimeEvent(context, {
			organizationId: tedi.organizationId,
			tediId: input.tediId,
			kind: "run.canceled",
			conversationId: input.conversationId,
			runId: input.runId,
			payload: {
				status: "canceled",
				reason: input.reason,
			},
			runtimeExternalId: input.runId,
			runtimeMetadata: {
				source: "cognitiveRuntime.stopRun",
				dispatch: "tedi.isolate.cancel-turn",
				cancelDetail: cancelResult.detail ?? null,
			},
		});
		return {
			ok: true,
			event,
		};
	});
