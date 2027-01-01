import { isServiceBinding } from "@tedix/worker-kit/request-auth";
import { Hono } from "hono";
import type { AppEnv } from "../types";
import type { PublicationRequest } from "./authority";

export const cloudPublishRoutes = new Hono<AppEnv>();

const RUNNING = new Set([
	"queued",
	"running",
	"waiting",
	"waitingForPause",
	"paused",
]);

// authz: service binding only. Starting a publication grants nothing: the
// workflow reads every authority from stored records itself.
cloudPublishRoutes.post("/internal/cloud-publish/start", async (c) => {
	if (!isServiceBinding(c.req.raw.headers))
		return c.json({ started: false, error: "service_binding_required" }, 401);
	const workflow = c.env.CLOUD_PUBLISH_WORKFLOW;
	if (!workflow || !c.env.PUBLISHER_BROKER || !c.env.PRIVATE_SCAN)
		return c.json({ started: false, error: "publisher_not_bound" }, 503);
	const body = (await c.req.json().catch(() => null)) as Record<
		string,
		unknown
	> | null;
	const { organizationId, tediId, workItemId, attemptId } = body ?? {};
	if (
		typeof organizationId !== "string" ||
		typeof tediId !== "string" ||
		typeof workItemId !== "string" ||
		typeof attemptId !== "string"
	)
		return c.json({ started: false, error: "invalid_request" }, 400);
	const params: PublicationRequest = {
		organizationId,
		tediId,
		workItemId,
		attemptId,
	};
	// One instance per Attempt, so two publishers never hold the same commit.
	const id = `publish-${attemptId}`;
	try {
		await workflow.create({ id, params });
		return c.json({ started: true });
	} catch (error) {
		const status = await (await workflow.get(id)).status().catch(() => null);
		if (status && RUNNING.has(status.status)) return c.json({ started: true });
		throw error;
	}
});
