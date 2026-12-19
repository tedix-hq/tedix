import {
	JsonValueSchema,
	type JsonValue,
} from "@tedix/api-contract/schemas/common";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { getOsGadget } from "@tedix/db/queries/os-workspaces/gadgets";
import { getOsGadgetRevision } from "@tedix/db/queries/os-workspaces/gadget-revisions";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { readTextCapped } from "@tedix/worker-kit/capped-body";
import type { Context } from "hono";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import {
	appTriggerExecutionId,
	fireAppTrigger,
	triggersOf,
} from "./os-app-triggers";

/** A signed webhook delivery older or newer than this is refused. */
const APP_TRIGGER_WEBHOOK_SKEW_SECONDS = 300;
const WEBHOOK_BODY_LIMIT = 60_000;

async function hmacHex(key: string, message: string): Promise<string> {
	const imported = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(key),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const signature = await crypto.subtle.sign(
		"HMAC",
		imported,
		new TextEncoder().encode(message),
	);
	return Array.from(new Uint8Array(signature), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
}

/** The signing secret of one webhook trigger; renaming the trigger rotates it. */
export function appTriggerWebhookSecret(
	masterKey: string,
	scope: { organizationId: string; gadgetId: string; triggerId: string },
): Promise<string> {
	if (!masterKey) throw new Error("App trigger signing unavailable");
	return hmacHex(
		masterKey,
		`tedix:app-trigger-webhook:v1:${scope.organizationId}:${scope.gadgetId}:${scope.triggerId}`,
	);
}

export function appTriggerWebhookPath(scope: {
	organizationId: string;
	gadgetId: string;
	triggerId: string;
}): string {
	return `/webhooks/app-triggers/${encodeURIComponent(scope.organizationId)}/${scope.gadgetId}/${scope.triggerId}`;
}

function timingSafeEqual(left: string, right: string): boolean {
	if (left.length !== right.length) return false;
	let diff = 0;
	for (let index = 0; index < left.length; index++)
		diff |= left.charCodeAt(index) ^ right.charCodeAt(index);
	return diff === 0;
}

/**
 * `POST /webhooks/app-triggers/:orgId/:gadgetId/:triggerId`. The sender signs
 * `<timestamp>.<raw body>` with the trigger's secret (HMAC-SHA256, hex) and
 * sends `X-Tedix-Timestamp` (Unix seconds) and `X-Tedix-Signature:
 * sha256=<hex>`. Anything unverifiable answers 401 without saying why; a
 * deployment without SECRETS_MASTER_KEY answers 503.
 */
export async function handleAppTriggerWebhook(
	c: Context<{ Bindings: CloudflareEnv }>,
): Promise<Response> {
	const organizationId = c.req.param("orgId") ?? "";
	const gadgetId = c.req.param("gadgetId") ?? "";
	const triggerId = c.req.param("triggerId") ?? "";
	const denied = () => c.json({ error: "Invalid signature" }, 401);
	const timestamp = c.req.header("x-tedix-timestamp") ?? "";
	const signature = c.req.header("x-tedix-signature") ?? "";
	const seconds = Number(timestamp);
	if (
		!/^\d{1,12}$/.test(timestamp) ||
		!/^sha256=[0-9a-f]{64}$/.test(signature) ||
		Math.abs(Date.now() / 1000 - seconds) > APP_TRIGGER_WEBHOOK_SKEW_SECONDS
	)
		return denied();
	const masterKey = c.env.SECRETS_MASTER_KEY;
	if (!masterKey)
		return c.json({ error: "App trigger signing unavailable" }, 503);
	// The signature needs the body, so cap the read itself: nothing here has
	// been authenticated yet.
	const body = await readTextCapped(c.req.raw, WEBHOOK_BODY_LIMIT);
	if (body === null) return c.json({ error: "Payload too large" }, 413);
	const expected = await appTriggerWebhookSecret(masterKey, {
		organizationId,
		gadgetId,
		triggerId,
	}).then((secret) => hmacHex(secret, `${timestamp}.${body}`));
	if (!timingSafeEqual(signature, `sha256=${expected}`)) return denied();
	const db = coreQueryDb(c.env);
	const gadget = await getOsGadget(db, { organizationId, gadgetId });
	const revision = gadget?.currentRevisionId
		? await getOsGadgetRevision(db, {
				organizationId,
				revisionId: gadget.currentRevisionId,
			})
		: undefined;
	const workspace = gadget
		? await getOsWorkspace(db, {
				organizationId,
				workspaceId: gadget.workspaceId,
			})
		: undefined;
	const trigger = revision
		? triggersOf(revision.manifest).find(
				(candidate) =>
					candidate.kind === "webhook" && candidate.id === triggerId,
			)
		: undefined;
	if (
		!gadget ||
		gadget.status !== "active" ||
		workspace?.status !== "active" ||
		!revision ||
		revision.gadgetId !== gadget.id ||
		!trigger
	)
		return denied();
	let payload: JsonValue = null;
	if (body.length > 0) {
		try {
			payload = JsonValueSchema.parse(JSON.parse(body));
		} catch {
			return c.json({ error: "Body must be JSON" }, 400);
		}
	}
	const executionId = await appTriggerExecutionId([
		gadget.id,
		trigger.id,
		"webhook",
		timestamp,
		signature,
	]);
	try {
		const outcome = await fireAppTrigger(
			c.env,
			db,
			{
				organizationId,
				workspaceId: gadget.workspaceId,
				gadgetId: gadget.id,
				revisionId: revision.id,
				revisionCreatedAt: revision.createdAt,
				createdByKind: revision.createdByKind,
				createdById: revision.createdById,
			},
			trigger,
			{
				trigger: trigger.id,
				kind: "webhook",
				firedAt: new Date(seconds * 1000).toISOString(),
				body: payload,
			},
			executionId,
		);
		// Tell the sender plainly that nothing ran, rather than a 200.
		if (outcome === "disabled")
			return c.text("This trigger is switched off.", 409);
		return c.json({ runId: executionId, status: outcome });
	} catch (error) {
		console.error("app_trigger_webhook_failed", {
			gadgetId: gadget.id,
			triggerId: trigger.id,
			executionId,
			exception: safeExceptionTopology(error),
		});
		return c.json({ runId: executionId, status: "failed" }, 502);
	}
}
