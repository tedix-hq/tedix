import { implement } from "@orpc/server";
import { osGadgetStateContract } from "@tedix/api-contract/contracts/os-gadget-state";
import {
	OsGadgetStateRecordSchema,
	OsGadgetStateMutationResultSchema,
} from "@tedix/api-contract/schemas/os-gadget-state";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import {
	deleteGadgetStateAsPerson,
	getGadgetState,
	listGadgetState,
	MAX_GADGET_STATE_KEYS,
	mutateGadgetState,
} from "@tedix/db/queries/os-workspaces/gadget-state";
import type { OsGadgetStateRow } from "@tedix/db/schema/os-gadget-state";

import { AUTHZ } from "../orpc-authorization";
import {
	type BaseContext,
	createError,
	createReasonedError,
	ErrorCodes,
} from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { auditActor, emitAuditEvent } from "../audit-helpers";
import {
	authorizeGadgetState,
	authorizeGadgetStateSources,
	mergeGadgetStateSources,
} from "../../services/os-gadget-state-authority";
import { requireWorkspaceCollaboratorAccess } from "../../services/workspace-collaborator-access";
import { canonicalDigest } from "../../lib/blueprint-digest";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
const os = implement(osGadgetStateContract).$context<BaseContext>();
const authed = os.use(withAuth);
const read = authed.use(AUTHZ.osRead);
const write = authed.use(AUTHZ.osRun);
function project(row: OsGadgetStateRow) {
	return OsGadgetStateRecordSchema.parse({
		key: row.key,
		revision: row.revision,
		value: row.value === null ? null : JSON.parse(row.value),
		deleted: row.deleted,
		accessEnvelope: JSON.parse(row.accessEnvelope),
		executionId: row.executionId,
		updatedAt: row.updatedAt,
	});
}
const get = read.get.handler(async ({ context, input }) => {
	const { scope } = await authorizeGadgetState(context, input, false);
	const row = await getGadgetState(coreQueryDb(context.env), scope, input.key);
	if (row)
		await authorizeGadgetStateSources(
			context,
			scope.organizationId,
			row.accessEnvelope,
		);
	return { record: row ? project(row) : null };
});
const list = read.list.handler(async ({ context, input }) => {
	const { scope } = await authorizeGadgetState(context, input, false);
	const rows = await listGadgetState(coreQueryDb(context.env), scope, {
		...input,
		limit: input.limit + 1,
	});
	const visible = rows.slice(0, input.limit);
	const envelopes = new Set(visible.map((row) => row.accessEnvelope));
	for (const envelope of envelopes)
		await authorizeGadgetStateSources(context, scope.organizationId, envelope);
	return {
		items: visible.map(project),
		nextAfter: rows.length > input.limit ? visible.at(-1)!.key : null,
	};
});
async function mutate(
	context: BaseContext,
	input: {
		workspaceId: string;
		gadgetId: string;
		execution?: { executionId: string; executionEpoch: number };
		key: string;
		expectedRevision: number;
		idempotencyKey: string;
		value?: unknown;
	},
	deleted: boolean,
) {
	const { scope, fence, accessEnvelope } = await authorizeGadgetState(
		context,
		input,
		true,
	);
	if (!fence)
		throw createError(ErrorCodes.FORBIDDEN, "A live app execution is required");
	const db = coreQueryDb(context.env);
	const old = await getGadgetState(db, scope, input.key);
	if (old)
		await authorizeGadgetStateSources(
			context,
			scope.organizationId,
			old.accessEnvelope,
		);
	const merged = mergeGadgetStateSources(
		old?.accessEnvelope ?? null,
		accessEnvelope,
	);
	const digest = await canonicalDigest({ ...input, deleted });
	const receipt = await mutateGadgetState(db, {
		...fence,
		key: input.key,
		expectedRevision: input.expectedRevision,
		idempotencyKey: input.idempotencyKey,
		digest,
		value: deleted ? null : JSON.stringify(input.value),
		deleted,
		accessEnvelope: JSON.stringify(merged),
		now: new Date().toISOString(),
	});
	if (receipt.digest !== digest)
		throw createError(
			ErrorCodes.CONFLICT,
			"Idempotency key already belongs to a different app state mutation",
		);
	if (receipt.status === "key_limit_reached")
		throw createReasonedError(
			ErrorCodes.UNPROCESSABLE_CONTENT,
			receipt.status,
			`An app can store at most ${MAX_GADGET_STATE_KEYS} state keys, including deleted keys`,
		);
	const record = receipt.result
		? OsGadgetStateRecordSchema.parse(JSON.parse(receipt.result))
		: null;
	if (record)
		await authorizeGadgetStateSources(
			context,
			scope.organizationId,
			JSON.stringify(record.accessEnvelope),
		);
	return OsGadgetStateMutationResultSchema.parse({
		outcome: receipt.status,
		record,
	});
}
const put = write.put.handler(({ context, input }) =>
	mutate(context, input, false),
);
const remove = write.delete.handler(({ context, input }) =>
	mutate(context, input, true),
);
/**
 * A signed-in owner or builder deletes a record from the app's Data view. No
 * app run is involved, so the runtime fence does not apply: the workspace
 * role does. Runtime put and delete keep their own authority unchanged.
 */
const ownerDelete = write.ownerDelete.handler(async ({ context, input }) => {
	if (context.authType !== "user" || !context.user?.sub || context.tediId)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only a signed-in person can delete app data here",
		);
	await requireWorkspaceCollaboratorAccess(
		context,
		input.workspaceId,
		"app.edit",
	);
	const { scope } = await authorizeGadgetState(context, input, false);
	const db = coreQueryDb(context.env);
	const old = await getGadgetState(db, scope, input.key);
	if (old)
		await authorizeGadgetStateSources(
			context,
			scope.organizationId,
			old.accessEnvelope,
		);
	const digest = await canonicalDigest({
		...input,
		deleted: true,
		by: "person",
	});
	const now = new Date().toISOString();
	const receipt = await deleteGadgetStateAsPerson(db, {
		...scope,
		key: input.key,
		expectedRevision: input.expectedRevision,
		idempotencyKey: input.idempotencyKey,
		digest,
		now,
	});
	if (receipt.digest !== digest)
		throw createError(
			ErrorCodes.CONFLICT,
			"Idempotency key already belongs to a different app state mutation",
		);
	const result = OsGadgetStateMutationResultSchema.parse({
		outcome: receipt.status,
		record: receipt.result ? JSON.parse(receipt.result) : null,
	});
	// The record keeps the app run that last wrote it; this row names the
	// person. Only the call that applied the tombstone writes it, not a replay.
	if (result.outcome === "applied" && result.record?.updatedAt === now) {
		const actor = auditActor(context);
		try {
			await emitAuditEvent(context.db, {
				organizationId: scope.organizationId,
				actorId: actor.actorId,
				actorType: actor.actorType,
				action: "os.gadget_state.deleted",
				resourceType: "os_gadget",
				resourceId: scope.gadgetId,
				metadata: {
					workspaceId: scope.workspaceId,
					key: input.key,
					revision: result.record.revision,
					...actor.actorMetadata,
				},
				ipAddress: context.headers.get("CF-Connecting-IP"),
				userAgent: context.headers.get("User-Agent"),
			});
		} catch (error) {
			// The deletion already committed; never report it as failed.
			console.error("os_gadget_state_delete_audit_failed", {
				gadgetId: scope.gadgetId,
				exception: safeExceptionTopology(error),
			});
		}
	}
	return result;
});
/** Canonical state router; registry and MCP projection are owned by the product host. */
export const osGadgetStateContractRouter = os.router({
	get,
	list,
	put,
	delete: remove,
	ownerDelete,
});
