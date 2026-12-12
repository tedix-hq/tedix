import {
	decodeAuditCursor,
	encodeAuditCursor,
} from "@tedix/api-contract/schemas/audit-cursor";
/**
 * oRPC Audit Router
 * Audit trail search and retrieval for compliance and debugging
 *
 * Guarded with observability read access.
 */

import { implement } from "@orpc/server";
import { auditContract } from "@tedix/api-contract/contracts/audit";
import {
	AUDIT_EXPORT_ATTRIBUTION_KEYS,
	AUDIT_EXPORT_TRUNCATED_MARKER,
	PoppyDoorRequestSchema,
	type AuditExportFormat,
} from "@tedix/api-contract/schemas/audit";
import {
	getAuditEventsByResource as getAuditEventsByResourceQuery,
	insertAuditEvent,
	searchAuditEvents as searchAuditEventsQuery,
} from "@tedix/db/queries/audit";
import * as organizationLog from "../../services/organization-log";
import { enqueueGatewayChangeRecord } from "../../services/request-write-queue";
import { toJsonRecord } from "@tedix/db/utils/json";
import { MCP_TELEMETRY_ACTIONS } from "@tedix/db/utils/audit-telemetry";
import {
	compareTimestampId,
	mergeLogStoreRows,
} from "@tedix/db/utils/log-store";
import type { DsseEnvelope } from "@tedix/agent-governance/seal";
import { loadChangeRecordSigningKey } from "../../lib/change-record-signing-key";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { spillAuditMetadata } from "../../lib/audit-metadata-spill";
import { emitMcpTelemetryLines } from "../../services/mcp-telemetry-queue";
import { readRecentMcpTelemetry } from "../../services/mcp-telemetry-archive";
import {
	type AuditEventOutput,
	toAuditEventOutput,
} from "../../lib/audit-event-output";
import { isActiveOwnerOrAdmin } from "../org-membership";
import { withOrg } from "../org-scope";
import { createError, ErrorCodes, type BaseContext } from "../orpc";
import { withAuthorization } from "../orpc-authorization";
import { withAuth, withServiceAuth } from "../orpc-forwarded-identity";

const auditOs = implement(auditContract).$context<BaseContext>();
const authedOs = auditOs.use(withAuth);
export const AUDIT_READ_PERMISSION = "analytics:read";
export const AUDIT_READ_SCOPE = "analytics:read";

// =============================================================================
// HELPERS
// =============================================================================

/** Rows per search page while collecting an export. */
export const AUDIT_EXPORT_PAGE_SIZE = 500;

const AUDIT_EXPORT_BASE_COLUMNS = [
	"timestamp",
	"id",
	"actorType",
	"actorId",
	"action",
	"resourceType",
	"resourceId",
] as const;

function csvCell(value: unknown): string | null {
	if (value === undefined || value === null) return null;
	return typeof value === "string" ? value : JSON.stringify(value);
}

function metadataRecord(
	metadata: AuditEventOutput["metadata"],
): Record<string, unknown> | null {
	return metadata && typeof metadata === "object" && !Array.isArray(metadata)
		? (metadata as Record<string, unknown>)
		: null;
}

/**
 * One row per event: the fixed columns, the attribution keys present on any
 * exported event (lifted from `metadata`), then the whole `metadata` as JSON.
 * A spilled body stays the pointer it was stored as.
 */
function auditEventsCsvRows(events: AuditEventOutput[]): (string | null)[][] {
	const attribution = AUDIT_EXPORT_ATTRIBUTION_KEYS.filter((key) =>
		events.some((event) => metadataRecord(event.metadata)?.[key] != null),
	);
	return [
		[...AUDIT_EXPORT_BASE_COLUMNS, ...attribution, "metadata"],
		...events.map((event) => {
			const metadata = metadataRecord(event.metadata);
			return [
				...AUDIT_EXPORT_BASE_COLUMNS.map((column) => csvCell(event[column])),
				...attribution.map((key) => csvCell(metadata?.[key])),
				csvCell(event.metadata),
			];
		}),
	];
}

/**
 * `audit-events-<stamp>.<format>`; a capped export that left matching events
 * out says so in its name: `audit-events-<stamp>-truncated-<rows>.<format>`.
 */
function exportFilename(
	format: AuditExportFormat,
	exportedAt: Date,
	truncatedAt?: number,
): string {
	const stamp = exportedAt
		.toISOString()
		.replace(/\.\d{3}Z$/, "Z")
		.replaceAll(":", "-");
	const suffix = truncatedAt === undefined ? "" : `-truncated-${truncatedAt}`;
	return `audit-events-${stamp}${suffix}.${format}`;
}

// =============================================================================
// PROCEDURES
// =============================================================================

export const searchAuditEvents = authedOs.search
	.use(withAuthorization(AUDIT_READ_PERMISSION, AUDIT_READ_SCOPE))
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;

		const limit = input?.limit ?? 50;
		const offset = input?.cursor ? 0 : (input?.offset ?? 0);

		const filters = {
			organizationId: orgId,
			actorId: input?.actorId,
			action: input?.action,
			resourceType: input?.resourceType,
			resourceId: input?.resourceId,
			startDate: input?.startDate,
			endDate: input?.endDate,
		};
		const cursor = input?.cursor ? decodeAuditCursor(input.cursor) : undefined;
		// When an archive is present, apply the offset after combining the sources.
		const databaseOffset = context.env.MCP_TELEMETRY_ARCHIVE ? 0 : offset;
		const mergeOffset = offset - databaseOffset;
		const [historical, archived] = await Promise.all([
			searchAuditEventsQuery(context.db, {
				...filters,
				limit: limit + mergeOffset + 1,
				offset: databaseOffset,
				cursor,
			}),
			readRecentMcpTelemetry(context.env, filters),
		]);
		const compare = compareTimestampId("desc");
		const boundary = cursor && {
			timestamp: new Date(cursor.timestamp),
			id: cursor.id,
		};
		const afterCursor = boundary
			? archived.filter((row) => compare(row, boundary) > 0)
			: archived;
		const data = afterCursor.length
			? mergeLogStoreRows([historical.data, afterCursor], {
					compare,
					offset: mergeOffset,
					limit: limit + 1,
				})
			: historical.data.slice(mergeOffset, mergeOffset + limit + 1);

		return {
			data: data.slice(0, limit).map(toAuditEventOutput),
			pagination: {
				limit,
				offset,
				total: historical.total + archived.length,
				hasMore: data.length > limit,
				nextCursor:
					data.length > limit && data[limit - 1]
						? encodeAuditCursor({
								timestamp: data[limit - 1]!.timestamp.toISOString(),
								id: data[limit - 1]!.id,
							})
						: null,
			},
		};
	});

export const exportAuditEvents = authedOs.export
	.use(withAuthorization(AUDIT_READ_PERMISSION, AUDIT_READ_SCOPE))
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const exportedAt = new Date();
		// Pin the window to the export's start so events written while paging
		// cannot shift the offsets; ids are deduplicated for the same reason.
		const endDate =
			input.endDate && new Date(input.endDate) < exportedAt
				? input.endDate
				: exportedAt.toISOString();

		const filters = {
			organizationId: orgId,
			actorId: input.actorId,
			action: input.action,
			resourceType: input.resourceType,
			resourceId: input.resourceId,
			startDate: input.startDate,
			endDate,
		};
		const seen = new Set<string>();
		const events: AuditEventOutput[] = [];
		// Page through the same search query the trail reads, so events kept in
		// the logs store are exported alongside the main database's.
		let offset = 0;
		while (offset < input.limit) {
			const pageLimit = Math.min(AUDIT_EXPORT_PAGE_SIZE, input.limit - offset);
			const { data } = await searchAuditEventsQuery(context.db, {
				...filters,
				limit: pageLimit,
				offset,
			});
			for (const row of data) {
				if (seen.has(row.id)) continue;
				seen.add(row.id);
				events.push(toAuditEventOutput(row));
			}
			offset += data.length;
			if (data.length < pageLimit) break;
		}
		// The cap was reached: one probe past it says whether events were left out.
		const truncated =
			offset >= input.limit &&
			(
				await searchAuditEventsQuery(context.db, {
					...filters,
					limit: 1,
					offset,
				})
			).data.length > 0;

		const filename = exportFilename(
			input.format,
			exportedAt,
			truncated ? events.length : undefined,
		);
		if (input.format === "jsonl") {
			const body =
				events.map((event) => `${JSON.stringify(event)}\n`).join("") +
				(truncated
					? `${JSON.stringify({ [AUDIT_EXPORT_TRUNCATED_MARKER]: { truncated: true, events: events.length, limit: input.limit } })}\n`
					: "");
			return new File([body], filename, {
				type: "application/x-ndjson; charset=utf-8",
			});
		}
		// Deferred like the output exports: the writer stays off this router's
		// import graph until a CSV is asked for.
		const { encodeCsv } = await import("../../lib/os-output-csv");
		return new File([encodeCsv(auditEventsCsvRows(events))], filename, {
			type: "text/csv; charset=utf-8",
		});
	});

export const getAuditEventsByResource = authedOs.getByResource
	.use(withAuthorization(AUDIT_READ_PERMISSION, AUDIT_READ_SCOPE))
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;

		const events = await getAuditEventsByResourceQuery(
			context.db,
			orgId,
			input.resourceType,
			input.resourceId,
			100,
			input.actions,
		);

		return {
			data: events.map(toAuditEventOutput),
		};
	});

/**
 * Create an audit event (internal service endpoint)
 *
 * SECURITY: Uses service auth - called from MCP server
 * to bridge tool call telemetry into the platform audit trail.
 */
export const createAuditEvent = auditOs.createEvent
	.use(withServiceAuth)
	.handler(async ({ input, context }) => {
		const id = crypto.randomUUID();
		// Bodies over 4 KiB go to R2 with a pointer; the row keeps the scalars.
		const metadata =
			input.metadata === undefined
				? undefined
				: await spillAuditMetadata(toJsonRecord(input.metadata), {
						bucket: (context.env as { TEDI_R2_BUCKET?: R2Bucket })
							.TEDI_R2_BUCKET,
						organizationId: input.organizationId,
						auditId: id,
					});
		// MCP execution telemetry is archived through the Worker's
		// `mcp.telemetry` line to the R2 Logpush bucket, not the audit store.
		if (MCP_TELEMETRY_ACTIONS.has(input.action)) {
			await emitMcpTelemetryLines(input.organizationId, [
				{
					id,
					actorId: input.actorId,
					actorType: input.actorType,
					action: input.action,
					resourceType: input.resourceType,
					...(input.resourceId === undefined
						? {}
						: { resourceId: input.resourceId }),
					...(metadata === undefined ? {} : { metadata }),
					occurredAt: new Date().toISOString(),
				},
			]);
			return { success: true as const };
		}
		await insertAuditEvent(context.db, {
			id,
			organizationId: input.organizationId,
			actorId: input.actorId,
			actorType: input.actorType,
			action: input.action,
			resourceType: input.resourceType,
			resourceId: input.resourceId,
			metadata,
		});

		return { success: true as const };
	});

export const createMcpAuditBatch = auditOs.createTelemetryBatch
	.use(withServiceAuth)
	.handler(async ({ input, context }) => {
		const events = await Promise.all(
			input.events.map(async (event) => {
				const id = crypto.randomUUID();
				return {
					...event,
					id,
					organizationId: input.organizationId,
					occurredAt: new Date(event.occurredAt),
					metadata:
						event.metadata === undefined
							? undefined
							: await spillAuditMetadata(toJsonRecord(event.metadata), {
									bucket: context.env.TEDI_R2_BUCKET,
									organizationId: input.organizationId,
									auditId: id,
								}),
				};
			}),
		);
		await emitMcpTelemetryLines(
			input.organizationId,
			events.map((event) => ({
				id: event.id,
				actorId: event.actorId,
				actorType: event.actorType,
				action: event.action,
				resourceType: event.resourceType,
				...(event.resourceId === undefined
					? {}
					: { resourceId: event.resourceId }),
				...(event.metadata === undefined ? {} : { metadata: event.metadata }),
				occurredAt: event.occurredAt.toISOString(),
			})),
		);
		return { success: true as const };
	});

/**
 * The gateway's change-record ledger: service binding only, and only from the
 * MCP gateway's own entrypoint. The organization is the one the gateway put
 * in `X-Tedix-Org-Id` (its resolved app's internal organization id), taken as
 * sent so an append can be queued without a lookup. It is never read from the
 * request body, so a record cannot be filed under or read from another
 * organization. A request the gateway carries for a caller is refused (every
 * tool call it forwards is stamped `X-Tedix-Mcp-Tool-Id`): only the gateway's
 * own ledger client may write or read here.
 */
function gatewayLedgerOrganizationId(context: BaseContext): string {
	const organizationId = context.headers.get("X-Tedix-Org-Id")?.trim();
	if (
		context.serviceBindingPrincipal !== "mcp-edge" ||
		context.headers.has("X-Tedix-Mcp-Tool-Id") ||
		context.headers.has("X-Tedix-Caller-Type") ||
		!organizationId ||
		organizationId === "system"
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Gateway change records require the MCP gateway and an organization",
		);
	return organizationId;
}

const appendChangeRecord = auditOs.appendChangeRecord
	.use(withServiceAuth)
	.handler(async ({ input, context }) => {
		const organizationId = gatewayLedgerOrganizationId(context);
		return enqueueGatewayChangeRecord(context.env, organizationId, {
			...input,
			actor: { ...input.actor, organizationId },
		});
	});
const listChangeRecords = auditOs.listChangeRecords
	.use(withServiceAuth)
	.handler(async ({ input, context }) => {
		const organizationId = gatewayLedgerOrganizationId(context);
		return organizationLog.listChangeRecords(organizationId, input);
	});
const getChangeRecord = auditOs.getChangeRecord
	.use(withServiceAuth)
	.handler(async ({ input, context }) => {
		const organizationId = gatewayLedgerOrganizationId(context);
		return organizationLog.getChangeRecord(organizationId, input.id);
	});

const recordPoppyDoorRequest = auditOs.recordPoppyDoorRequest
	.use(withServiceAuth)
	.handler(async ({ input, context }) => {
		const organizationId = gatewayLedgerOrganizationId(context);
		const { appId, time, ...metadata } = input;
		const occurredAt = new Date(time);
		await insertAuditEvent(context.db, {
			// Audit timestamps store seconds; the ID keeps subsecond request order.
			id: `${occurredAt.toISOString()}:${crypto.randomUUID()}`,
			organizationId,
			actorId: "poppy-door",
			actorType: "anonymous",
			action: "mcp.door.request",
			resourceType: "poppy_door",
			resourceId: appId,
			occurredAt,
			metadata: { ...metadata, time: occurredAt.toISOString() },
		});
		return { success: true as const };
	});

const listPoppyDoorRequests = authedOs.listPoppyDoorRequests
	.use(withAuthorization(AUDIT_READ_PERMISSION, AUDIT_READ_SCOPE))
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const rows = await getAuditEventsByResourceQuery(
			context.db,
			context.organizationId,
			"poppy_door",
			input.appId,
			input.limit,
		);
		return {
			appId: input.appId,
			requests: rows.map((row) => PoppyDoorRequestSchema.parse(row.metadata)),
		};
	});

/** Gateway change records and their checkpoints are for owners and admins. */
async function assertGatewayChangeRecordReader(
	context: BaseContext,
	organizationId: string,
): Promise<void> {
	const subject =
		context.authType === "user" ? context.user?.sub : context.descopeUserId;
	if (
		!subject ||
		!(await isActiveOwnerOrAdmin(context, organizationId, subject))
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only an active owner or admin can read gateway change records",
		);
}

/**
 * An owner's or admin's read of their own organization's ledger. Separate
 * from the gateway-only procedures above: the organization is the caller's
 * authenticated one and no input can name another.
 */
const listOrganizationGatewayChangeRecords = authedOs.listGatewayChangeRecords
	.use(withAuthorization(AUDIT_READ_PERMISSION, AUDIT_READ_SCOPE))
	.use(withOrg)
	.handler(async ({ input, context }) => {
		await assertGatewayChangeRecordReader(context, context.organizationId);
		const { afterSequence, limit, ...range } = input;
		const { records, ...metadata } =
			await organizationLog.readChangeRecordRange(
				context.organizationId,
				range,
				{ afterSequence, limit: limit + 1 },
			);
		const page = records.slice(0, limit);
		return {
			from: range.from,
			until: range.until,
			exportedAt: new Date().toISOString(),
			...metadata,
			records: page,
			nextAfterSequence:
				records.length > limit ? (page.at(-1)?.sequence ?? null) : null,
		};
	});

/**
 * The checkpoints that let a reader verify an export of the records offline
 * (`verifyChain` in `@tedix/agent-governance/seal`), with the current public
 * key. The key is returned for convenience only: a verifier must obtain the
 * public key out of band (from the organization, not from this response) to
 * trust a signature, since whoever could alter the records could also alter
 * what this read returns.
 */
const listOrganizationGatewayChangeRecordCheckpoints =
	authedOs.listGatewayChangeRecordCheckpoints
		.use(withAuthorization(AUDIT_READ_PERMISSION, AUDIT_READ_SCOPE))
		.use(withOrg)
		.handler(async ({ input, context }) => {
			await assertGatewayChangeRecordReader(context, context.organizationId);
			const rows = await organizationLog.listChangeRecordCheckpoints(
				context.organizationId,
				{
					fromSequence: input.fromSequence,
					untilSequence: input.untilSequence,
					sealedFrom: input.from,
					sealedUntil: input.until,
					afterLastSequence: input.afterLastSequence,
					limit: input.limit + 1,
				},
			);
			const page = rows.slice(0, input.limit);
			let publicKey: {
				keyId: string;
				algorithm: "Ed25519";
				spki: string;
			} | null = null;
			try {
				const key = await loadChangeRecordSigningKey(context.env);
				if (key)
					publicKey = {
						keyId: key.keyId,
						algorithm: "Ed25519",
						spki: key.publicKeySpki,
					};
			} catch (error) {
				// A broken key fails the sealer's cron receipt; the read still
				// returns the stored checkpoints.
				console.warn(
					JSON.stringify({
						event: "gateway_change_records.signing_key_unreadable",
						exception: safeExceptionTopology(error),
					}),
				);
			}
			return {
				exportedAt: new Date().toISOString(),
				checkpoints: page.map((row) => ({
					...row,
					envelope: row.envelope
						? (JSON.parse(row.envelope) as DsseEnvelope)
						: null,
				})),
				nextAfterLastSequence:
					rows.length > input.limit
						? (page.at(-1)?.lastSequence ?? null)
						: null,
				publicKey,
			};
		});

export const auditContractRouter = auditOs.router({
	recordPoppyDoorRequest,
	listPoppyDoorRequests,
	listGatewayChangeRecords: listOrganizationGatewayChangeRecords,
	listGatewayChangeRecordCheckpoints:
		listOrganizationGatewayChangeRecordCheckpoints,
	appendChangeRecord,
	listChangeRecords,
	getChangeRecord,
	search: searchAuditEvents,
	export: exportAuditEvents,
	getByResource: getAuditEventsByResource,
	createEvent: createAuditEvent,
	createTelemetryBatch: createMcpAuditBatch,
});
