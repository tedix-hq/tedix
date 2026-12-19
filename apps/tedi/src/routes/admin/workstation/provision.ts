import { coreDb } from "@tedix/db/core-store/scope";
import { getAuthoritativeWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-authority";
import { errorMessage } from "@tedix/worker-kit/error-message";
import type { Context } from "hono";
import type { AppEnv } from "../../../types";
import { persistentWorkstationEnvelope } from "./envelope";
import { workstationCorrelationFromBody } from "./process-context";
import { parseJsonBody } from "./process-runtime";
import { stringBodyValue } from "./shared";

export async function provisionWorkstation(c: Context<AppEnv>) {
	const body = (await parseJsonBody(c)) ?? {};
	const attemptId = stringBodyValue(body, "attemptId");
	const workItemId = stringBodyValue(body, "workItemId");
	const tediConfig = c.get("tediConfig");
	if (attemptId || workItemId) {
		if (!attemptId || !workItemId || !tediConfig.organizationId)
			return c.json(
				{ ok: false, error: "Invalid governed Work authority" },
				403,
			);
		try {
			await getAuthoritativeWorkItemAttempt(coreDb(c.env), {
				orgId: tediConfig.organizationId,
				workItemId,
				attemptId,
				executor: { type: "tedi", id: tediConfig.id },
			});
		} catch {
			return c.json(
				{ ok: false, error: "Work Attempt is not authoritative" },
				403,
			);
		}
	}
	if (
		body.preparation !== undefined &&
		body.preparation !== "shell" &&
		body.preparation !== "repository"
	)
		return c.json({ ok: false, error: "Invalid preparation" }, 400);
	const unavailable = {
		code: "workstation_provisioning_unavailable",
		retryable: true,
	};
	try {
		const envelope = await persistentWorkstationEnvelope(
			c,
			null,
			"provisioning",
			"shell",
			{
				attemptId,
				preparation: body.preparation === "shell" ? "shell" : "repository",
				executionId:
					typeof body.executionId === "string" ? body.executionId : null,
				...workstationCorrelationFromBody(body),
			},
		);
		const persisted = envelope.workstationPersistence.status === "persisted";
		return c.json(
			{
				accepted: persisted,
				ok: persisted,
				ready: false,
				status: "provisioning",
				...envelope,
				...(!persisted ? unavailable : {}),
			},
			persisted ? 202 : 503,
		);
	} catch (error) {
		console.warn("[workstation] provisioning failed", errorMessage(error));
		return c.json(
			{
				accepted: false,
				ok: false,
				ready: false,
				error: "workstation provisioning is unavailable",
				...unavailable,
			},
			503,
		);
	}
}
