import { call as callProcedure } from "@orpc/server";
import { mintWorkspaceAppSession } from "@tedix/auth/workspace-app-session";
import { listTedixPeople } from "@tedix/db/queries/os-collaborators/people";
import { listOsAppRevisionNotes } from "@tedix/db/queries/os-workspaces/collaboration";
import { listOsGadgetRevisions } from "@tedix/db/queries/os-workspaces/gadget-revisions";
import { requireWorkspaceCollaboratorAccess } from "../../services/workspace-collaborator-access";
import {
	announceAppState,
	listAppServerStorage,
	deleteAppServerStorage,
	loadAppRuntimeRevision,
} from "../../services/os-app-runtime-code";
import { auditActor, emitAuditEvent } from "../audit-helpers";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { queryDb } from "./workspace-request-context";
import { mapGadgetRevision } from "./workspace-mappers";
import { requireBuilder } from "./os-app-drafts";
import { author, load, read, resolve } from "./os-app-runtime-shared";

/**
 * A session for the storage view of the published app. Only a signed-in
 * person who can build in this workspace (or owns it) gets one: never a
 * tedi, a machine, a share guest or a `use` member.
 */
async function storageSession(
	context: BaseContext,
	input: { workspaceId: string; gadgetId: string },
) {
	if (context.authType !== "user" || !context.user?.sub || context.tediId)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only a signed-in person can see app storage here",
		);
	await requireWorkspaceCollaboratorAccess(
		context,
		input.workspaceId,
		"app.edit",
	);
	const scope = await resolve(context, input);
	const code = await load(context, scope);
	const session = await mintWorkspaceAppSession(
		context.env.SECRETS_MASTER_KEY,
		{
			...scope,
			role: "build",
			revision: code.revision,
			grants: code.grants,
			codeDigest: code.digest,
			config: code.config,
			compatibilityDate: code.compatibilityDate,
		},
	);
	return { scope, session: session.token };
}
export const listStorage = read.listStorage.handler(
	async ({ context, input }) => {
		const { session } = await storageSession(context, input);
		return listAppServerStorage(context.env, {
			session,
			limit: input.limit,
			...(input.prefix ? { prefix: input.prefix } : {}),
			...(input.after ? { after: input.after } : {}),
		});
	},
);
export const deleteStorage = author.deleteStorage.handler(
	async ({ context, input }) => {
		const { scope, session } = await storageSession(context, input);
		const result = await deleteAppServerStorage(context.env, {
			session,
			key: input.key,
		});
		if (result.deleted) {
			await announceAppState(queryDb(context), scope);
			const actor = auditActor(context);
			try {
				await emitAuditEvent(context.db, {
					organizationId: scope.organizationId,
					actorId: actor.actorId,
					actorType: actor.actorType,
					action: "os.app_storage.deleted",
					resourceType: "os_gadget",
					resourceId: scope.gadgetId,
					metadata: {
						workspaceId: scope.workspaceId,
						revisionId: scope.revisionId,
						key: input.key,
						...actor.actorMetadata,
					},
					ipAddress: context.headers.get("CF-Connecting-IP"),
					userAgent: context.headers.get("User-Agent"),
				});
			} catch (error) {
				// The deletion already happened; never report it as failed.
				console.error("os_app_storage_delete_audit_failed", {
					gadgetId: scope.gadgetId,
					exception: safeExceptionTopology(error),
				});
			}
		}
		return result;
	},
);
export const revisions = read.revisions.handler(async ({ context, input }) => {
	const scope = await resolve(context, input);
	const rows = await listOsGadgetRevisions(queryDb(context), scope, {
		limit: input.limit,
	});
	const [notes, people] = await Promise.all([
		listOsAppRevisionNotes(queryDb(context), {
			organizationId: scope.organizationId,
			gadgetId: scope.gadgetId,
			revisions: rows,
		}),
		listTedixPeople(
			queryDb(context),
			rows
				.filter((row) => row.createdByKind === "user")
				.map((row) => row.createdById),
		),
	]);
	const names = new Map(
		people.map((person) => [
			person.userId,
			person.name?.trim() || person.email,
		]),
	);
	const callerId = context.authType === "user" ? context.user?.sub : undefined;
	return {
		revisions: rows.map((row) => {
			const name =
				row.createdByKind === "user" ? names.get(row.createdById) : undefined;
			return {
				...mapGadgetRevision(row),
				note: notes.get(row.id) ?? null,
				...(name
					? { author: { name, self: row.createdById === callerId } }
					: {}),
			};
		}),
	};
});
export const restoreRevision = author.restoreRevision.handler(
	async ({ context, input }) => {
		const scope = await requireBuilder(context, input);
		if (scope.revisionId !== input.expectedRevisionId)
			throw createError(ErrorCodes.CONFLICT, "App revision changed");
		const [old, current] = await Promise.all([
			loadAppRuntimeRevision(
				queryDb(context),
				{ organizationId: scope.organizationId, gadgetId: scope.gadgetId },
				input.revisionId,
			),
			load(context, scope),
		]);
		const { gadgetsRevise } = await import("./gadget-writes");
		const result = await callProcedure(
			gadgetsRevise,
			{
				workspaceId: scope.workspaceId,
				gadgetId: scope.gadgetId,
				manifest: old.manifest,
				files: old.files,
				note: `Restored from version ${old.revision}.`,
				expectedRevision: current.revision,
			},
			{ context },
		);
		return { revision: result.revision };
	},
);

export const preview = author.preview.handler(async ({ context, input }) => {
	const scope = await requireBuilder(context, input);
	const code = await loadAppRuntimeRevision(
		queryDb(context),
		{ organizationId: scope.organizationId, gadgetId: scope.gadgetId },
		input.revisionId,
	);
	const session = await mintWorkspaceAppSession(
		context.env.SECRETS_MASTER_KEY,
		{
			...scope,
			revisionId: input.revisionId,
			previewId: input.previewId,
			revision: code.revision,
			config: code.config,
			compatibilityDate: code.compatibilityDate,
			grants: code.grants,
			codeDigest: code.digest,
		},
	);
	return {
		session: session.token,
		expiresAt: session.expiresAt,
		role: scope.role,
		revisionId: input.revisionId,
	};
});
