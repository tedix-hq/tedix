import {
	listOsAppClientErrorRevisions,
	listOsGadgetExecutionsByIds,
	OS_APP_CLIENT_ERROR_RECEIPT_ACTOR,
	OS_APP_CLIENT_ERROR_RECEIPTS_PER_REVISION,
	recordOsAppClientErrorReceipt,
} from "@tedix/db/queries/os-workspaces/execution-client-errors";
import {
	createOsGadgetExecution,
	getOsGadgetExecution,
} from "@tedix/db/queries/os-workspaces/executions";
import { getOsGadgetRevision } from "@tedix/db/queries/os-workspaces/gadget-revisions";
import { getOsGadget } from "@tedix/db/queries/os-workspaces/gadgets";
import { createError, ErrorCodes } from "../orpc";
import { queryDb } from "./workspace-request-context";
import {
	internal,
	read,
	resolve,
	verifiedSession,
} from "./os-app-runtime-shared";

/** A stable uuid-shaped id, so one error on one revision is one receipt. */
async function clientErrorReceiptId(parts: (string | number)[]) {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(parts.join("|")),
	);
	const hex = [...new Uint8Array(digest)]
		.slice(0, 16)
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
export const reportClientErrors = read.reportClientErrors.handler(
	async ({ context, input }) => {
		const { scope, session } = await verifiedSession(context, input);
		// The use role at least; a preview or draft page is not the live app.
		if ((scope.role as string) === "viewer")
			throw createError(ErrorCodes.FORBIDDEN, "App capability denied");
		if (session.previewId || session.proposalId) return { saved: 0 };
		const limited = await context.rateLimiter.limit({
			key: `app-client-errors:${scope.principal.kind}:${scope.principal.id}:${scope.gadgetId}`,
		});
		if (!limited.success)
			throw createError(
				ErrorCodes.TOO_MANY_REQUESTS,
				"Too many app error reports",
			);
		const db = queryDb(context);
		const revision = await getOsGadgetRevision(db, {
			organizationId: scope.organizationId,
			revisionId: scope.revisionId,
		});
		if (!revision || revision.gadgetId !== scope.gadgetId)
			throw createError(ErrorCodes.NOT_FOUND, "App revision unavailable");
		// One count per distinct kind and line; the message is never stored.
		const distinct = new Map<
			string,
			{ kind: string; line: number | null; count: number }
		>();
		for (const error of input.errors) {
			const key = `${error.kind}:${error.line ?? 0}`;
			const seen = distinct.get(key);
			if (seen) seen.count++;
			else
				distinct.set(key, {
					kind: error.kind,
					line: error.line ?? null,
					count: 1,
				});
		}
		const known = await listOsAppClientErrorRevisions(db, {
			organizationId: scope.organizationId,
			gadgetId: scope.gadgetId,
			revisionId: scope.revisionId,
		});
		let receipts = known.reduce((total, row) => total + row.receipts, 0);
		let saved = 0;
		const pending = await Promise.all(
			[...distinct.values()].map(async (error) => ({
				error,
				id: await clientErrorReceiptId([
					scope.gadgetId,
					scope.revisionId,
					error.kind,
					error.line ?? 0,
				]),
			})),
		);
		const existing = new Map(
			(
				await listOsGadgetExecutionsByIds(db, {
					organizationId: scope.organizationId,
					executionIds: pending.map(({ id }) => id),
				})
			).map((row) => [row.id, row]),
		);
		for (const { error, id } of pending) {
			const exists = existing.get(id);
			if (!exists && receipts >= OS_APP_CLIENT_ERROR_RECEIPTS_PER_REVISION)
				continue;
			const now = new Date().toISOString();
			const result = await recordOsAppClientErrorReceipt(
				db,
				{
					id,
					organizationId: scope.organizationId,
					workspaceId: scope.workspaceId,
					gadgetId: scope.gadgetId,
					revisionId: scope.revisionId,
					revision: revision.revision,
					status: "failed",
					error: `Browser ${error.kind} in revision ${revision.revision}${error.line ? ` at line ${error.line}` : ""}`,
					grantedCapabilities: "[]",
					policyDecision: JSON.stringify({
						allowed: true,
						reasons: ["client_error_report"],
					}),
					output: JSON.stringify({
						source: "browser",
						kind: error.kind,
						line: error.line,
						revision: revision.revision,
						count: error.count,
						firstSeenAt: now,
						lastSeenAt: now,
					}),
					createdByKind: "service",
					createdById: OS_APP_CLIENT_ERROR_RECEIPT_ACTOR,
					runtimeEnvironment: context.env.ENVIRONMENT,
					completedAt: now,
				},
				error.count,
				exists,
			);
			if (result === "created") receipts++;
			saved++;
		}
		return { saved };
	},
);
export const clientErrorStatus = read.clientErrorStatus.handler(
	async ({ context, input }) => {
		const scope = await resolve(context, input);
		const db = queryDb(context);
		const revision = await getOsGadgetRevision(db, {
			organizationId: scope.organizationId,
			revisionId: scope.revisionId,
		});
		if (!revision) return { revision: null, failingSinceRevision: null };
		const failing = new Set(
			(
				await listOsAppClientErrorRevisions(db, {
					organizationId: scope.organizationId,
					gadgetId: scope.gadgetId,
				})
			).map((row) => row.revision),
		);
		// Failing only while the current revision has errors; it began at the
		// oldest revision of the unbroken run of failing revisions before it.
		if (!failing.has(revision.revision))
			return { revision: revision.revision, failingSinceRevision: null };
		let since = revision.revision;
		while (failing.has(since - 1)) since--;
		return { revision: revision.revision, failingSinceRevision: since };
	},
);
export const recordTail = internal.recordTail.handler(
	async ({ context, input }) => {
		const existing = await getOsGadgetExecution(queryDb(context), {
			organizationId: input.organizationId,
			executionId: input.tailId,
		});
		if (existing) return { recorded: true };
		const revision = await getOsGadgetRevision(queryDb(context), {
			organizationId: input.organizationId,
			revisionId: input.revisionId,
		});
		const gadget = await getOsGadget(queryDb(context), {
			organizationId: input.organizationId,
			gadgetId: input.gadgetId,
		});
		// The host deletes a trace once this answers, so a trace whose app or
		// revision is gone (or never matched) is dropped instead of retried forever.
		if (
			!revision ||
			revision.gadgetId !== input.gadgetId ||
			gadget?.workspaceId !== input.workspaceId
		)
			return { recorded: false };
		let callId = input.callId;
		if (callId) {
			const call = await getOsGadgetExecution(queryDb(context), {
				organizationId: input.organizationId,
				executionId: callId,
			});
			// Keep the logs but not a link this app's own call cannot vouch for.
			if (
				!call ||
				call.workspaceId !== input.workspaceId ||
				call.gadgetId !== input.gadgetId ||
				call.revisionId !== input.revisionId ||
				!JSON.parse(call.grantedCapabilities).includes("app.call")
			)
				callId = undefined;
		}
		const failed = input.events.some(
			(event) =>
				event !== null &&
				typeof event === "object" &&
				"outcome" in event &&
				event.outcome !== "ok",
		);
		await createOsGadgetExecution(queryDb(context), {
			id: input.tailId,
			organizationId: input.organizationId,
			workspaceId: input.workspaceId,
			gadgetId: input.gadgetId,
			revisionId: input.revisionId,
			revision: revision.revision,
			status: failed ? "failed" : "completed",
			error: failed ? "App trace reported failure" : null,
			grantedCapabilities: "[]",
			policyDecision: JSON.stringify({
				allowed: true,
				reasons: ["runtime_trace"],
			}),
			output: JSON.stringify({ callId, events: input.events }),
			createdByKind: "service",
			createdById: "workspace-app-host",
			runtimeEnvironment: context.env.ENVIRONMENT,
			completedAt: new Date().toISOString(),
		});
		return { recorded: true };
	},
);
