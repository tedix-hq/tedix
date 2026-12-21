/**
 * Descope Audit Webhook Handler
 * Receives Descope audit events and writes them to the unified audit_events D1 table
 *
 * Security: HMAC-SHA256 signature verification via `x-descope-webhook-s256` header
 * Flow: Descope → Webhook → insertAuditEvent() → audit_events D1 table
 *
 * Event types include:
 * - LoginSucceed, LoginFailed (auth events)
 * - UserCreated, UserModified, UserDeleted (user lifecycle)
 * - RoleModified (RBAC changes)
 * - AccessKeyCreated, AccessKeyActivated, AccessKeyDeactivated (service keys)
 * - ConsentGiven, ConsentRevoked (consent management)
 * - TenantCreated, TenantModified (tenant lifecycle)
 *
 * @see https://docs.descope.com/connectors/connector-configuration-guides/network/audit-webhook
 */

import { DescopeAuditBatchSchema } from "@tedix/api-contract/schemas/descope-webhook";
import type { DbClient } from "@tedix/db/client";
import { coreDb } from "@tedix/db/core-store/scope";
import { insertAuditEvent } from "@tedix/db/queries/audit/write";
import { getOrganizationByDescopeId } from "@tedix/db/queries/organizations/records";
import { toJsonRecord } from "@tedix/db/utils/json";
import type { Context } from "hono";
import {
	deterministicAuditEventId,
	logDescopeFailure,
	mapDescopeEvent,
	verifyDescopeSignature,
} from "./descope-audit-event";

/**
 * Cached Descope tenant ID → organization ID mapping
 * Avoids repeated D1 lookups within a single webhook batch
 */
type OrgCache = Map<string, string | null>;

/**
 * Resolve Descope tenant ID to our D1 organization ID.
 * Uses a per-request cache to avoid duplicate lookups within a batch.
 */
async function resolveOrganizationId(
	db: DbClient,
	descopeTenantId: string,
	cache: OrgCache,
): Promise<string | null> {
	if (cache.has(descopeTenantId)) {
		return cache.get(descopeTenantId) ?? null;
	}

	const org = await getOrganizationByDescopeId(db, descopeTenantId);
	const orgId = org?.id ?? null;
	cache.set(descopeTenantId, orgId);
	return orgId;
}

/**
 * Maximum buffered body accepted before HMAC and JSON parsing. Content-Length
 * permits an early rejection; undeclared bodies are fully read before checking
 * their UTF-8 byte length. This does not bound allocation while reading them.
 */
const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024;

/**
 * Handle incoming Descope audit webhook events.
 *
 * Security:
 * 1. Reject declared oversize bodies before reading; check buffered body size
 *    before HMAC/JSON. Undeclared-body allocation is not bounded by this check.
 * 2. Verify HMAC-SHA256 signature from x-descope-webhook-s256 header over the
 *    RAW bytes (never a re-serialized parse)
 * 3. Reject requests with invalid/missing signatures
 * 4. Replay-protect by content-addressed primary key: a redelivered batch
 *    collides and is ignored rather than duplicating the audit trail
 *
 * Processing:
 * 1. Parse events array from webhook payload
 * 2. Resolve Descope tenant IDs to D1 organization IDs
 * 3. Map events to audit_events schema and insert
 * 4. Acknowledge only after persistence finishes; fail the request on storage errors
 */
export async function handleDescopeAuditWebhook(
	c: Context<{ Bindings: CloudflareEnv }>,
): Promise<Response> {
	const isDev = c.env.ENVIRONMENT === "development";

	try {
		// Step 0: Reject a declared oversize body before reading. Content-Length is a
		// cheap early reject; it is also attacker-controlled and absent under
		// chunked encoding, so the byte length of what we actually read is the
		// authority. Both are checked.
		const declaredLength = Number(c.req.header("content-length"));
		if (
			Number.isFinite(declaredLength) &&
			declaredLength > MAX_WEBHOOK_BODY_BYTES
		) {
			console.error(
				`[Descope Webhook] Rejected oversized body: content-length ${declaredLength} > ${MAX_WEBHOOK_BODY_BYTES}`,
			);
			return new Response("Payload Too Large", { status: 413 });
		}

		// Step 1: Read raw body for HMAC verification
		const rawBody = await c.req.text();
		const actualLength = new TextEncoder().encode(rawBody).byteLength;
		if (actualLength > MAX_WEBHOOK_BODY_BYTES) {
			console.error(
				`[Descope Webhook] Rejected oversized body: ${actualLength} bytes > ${MAX_WEBHOOK_BODY_BYTES}`,
			);
			return new Response("Payload Too Large", { status: 413 });
		}
		const signature = c.req.header("x-descope-webhook-s256");

		if (isDev) {
			console.log(
				`[Descope Webhook] Received event, signature present: ${!!signature}`,
			);
		}

		// Step 2: Verify HMAC — secret must be configured
		const secret = c.env.DESCOPE_WEBHOOK_SECRET;
		if (!secret) {
			console.error(
				"[Descope Webhook] DESCOPE_WEBHOOK_SECRET not configured — rejecting request",
			);
			return new Response("Internal Server Error", { status: 500 });
		}
		const isValid = await verifyDescopeSignature(signature, rawBody, secret);
		if (!isValid) {
			console.error("[Descope Webhook] Invalid HMAC signature");
			return new Response("Unauthorized", { status: 401 });
		}

		// Validate the complete signed provider batch before any database writes.
		let payload: unknown;
		try {
			payload = JSON.parse(rawBody);
		} catch {
			return c.json({ ok: false, error: "Invalid JSON" }, 400);
		}
		const parsed = DescopeAuditBatchSchema.safeParse(payload);
		if (!parsed.success) {
			return c.json({ ok: false, error: "Invalid audit batch" }, 400);
		}
		const events = parsed.data;

		if (isDev) {
			console.log(`[Descope Webhook] Processing ${events.length} events`);
		}

		// Acknowledge only after the bounded batch has persisted.
		const db = coreDb(c.env);
		const orgCache: OrgCache = new Map();
		let processed = 0;
		let skipped = 0;

		for (const event of events) {
			// Resolve organization from Descope tenant IDs
			let organizationId: string | null = null;

			if (event.tenants && event.tenants.length > 0) {
				for (const tenantId of event.tenants) {
					organizationId = await resolveOrganizationId(db, tenantId, orgCache);
					if (organizationId) break;
				}
			}

			if (!organizationId) {
				// Tenantless/unmapped events are outside this tenant-scoped archive.
				skipped++;
				// Events without a resolvable org are logged but skipped
				// (e.g., super-admin actions, events before tenant assignment)
				if (isDev) {
					console.log(
						`[Descope Webhook] Skipping event ${event.action} — no org resolved from tenants: ${event.tenants?.join(", ") ?? "none"}`,
					);
				}
				continue;
			}

			const row = mapDescopeEvent(event, organizationId);

			// Content-addressed PK + DO NOTHING: a redelivered or replayed
			// batch collides and is dropped instead of duplicating the trail.
			await insertAuditEvent(db, {
				id: await deterministicAuditEventId(organizationId, event),
				ignoreDuplicates: true,
				organizationId: row.organizationId,
				actorId: row.actorId,
				actorType: row.actorType,
				action: row.action,
				resourceType: row.resourceType,
				resourceId: row.resourceId,
				metadata: row.metadata === null ? null : toJsonRecord(row.metadata),
				ipAddress: row.ipAddress,
				// Descope's own event time, not receipt time. Delivery is
				// delayed and batch-based, so receipt time would misdate the event.
				occurredAt: new Date(event.occurred),
			});

			processed++;
		}

		if (isDev) {
			console.log(
				`[Descope Webhook] Processed ${processed}/${events.length} events`,
			);
		}

		return c.json({ ok: true, processed, skipped }, 200);
	} catch (error) {
		await logDescopeFailure("descope_audit.ingestion_failed", error);
		// Earlier inserts survive; deterministic IDs make a full retry safe.
		// Never acknowledge a failed lookup or write as a successful delivery.
		return c.json({ ok: false, error: "Audit ingestion failed" }, 503);
	}
}
