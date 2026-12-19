import type { Context } from "hono";
import { createWorkstationOutboundHandlerParams } from "../../../runtime/workstation-egress";
import type { AppEnv } from "../../../types";
import { ACTIVE_WORKSTATION_PROFILE_ID } from "./constants";
import { stringBodyValue, traceIdFromRequest } from "./shared";
import type { WorkstationSessionSelection } from "./types";

export async function applyRequestScopedWorkstationEgressContext(
	c: Context<AppEnv>,
	body: Record<string, unknown> | null,
	session: WorkstationSessionSelection,
): Promise<void> {
	const tediConfig = c.get("tediConfig");
	try {
		await c.get("sandbox").setOutboundPolicy(
			createWorkstationOutboundHandlerParams(tediConfig, {
				attemptId:
					stringBodyValue(body, "attemptId") ??
					session.leaseBundle?.workstationLease.attemptId,
				kernelRunId: stringBodyValue(body, "kernelRunId"),
				leaseId: session.leaseId,
				organizationId: tediConfig.organizationId,
				profileId: ACTIVE_WORKSTATION_PROFILE_ID,
				tediId: session.participantTediId,
				traceBundleId: stringBodyValue(body, "traceBundleId"),
				traceId: traceIdFromRequest(c) ?? stringBodyValue(body, "traceId"),
				workItemId:
					stringBodyValue(body, "workItemId") ??
					session.leaseBundle?.workstationLease.workItemId,
				workstationId: session.workstationId,
			}),
		);
	} catch (error) {
		console.warn(
			"[workstation] request-scoped egress context update failed",
			error instanceof Error ? error.message : String(error),
		);
	}
}
