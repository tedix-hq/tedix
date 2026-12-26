import { prepareReviewedMemoryImport } from "@tedix/agent-governance/memory-transfer";
import type { MemoryRevision } from "@tedix/agent-governance/types";
import {
	TEDI_CORE_MEMORY_LIMIT,
	TediMemoryNoteNameSchema,
} from "@tedix/api-contract/schemas/tedi-memory";
import {
	TediCoreMemoryImportValueSchema,
	TediMemoryNoteImportValueSchema,
} from "@tedix/api-contract/schemas/memory-import";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import {
	type TediMemoryBundleRow,
	TEDI_CORE_MEMORY_NAME,
} from "@tedix/db/queries/tedi-memory/documents";
import { getTediBySlug } from "@tedix/db/queries/tedi-reads";
import { assertOsWorkspaceVisible } from "../../../services/os-workspace-visibility";
import { memoryTextRefusal } from "../../../services/tedi-memory";
import { tediMemoryStore } from "../../../services/tedi-memory-store";
import { getRequestOrganizationMembership } from "../../org-membership";
import { requireOrgId } from "../../org-scope";
import { createError, ErrorCodes } from "../../orpc";
import { withAuthorization } from "../../orpc-authorization";
import { authed } from "./policy-operations";

function tediDocument(revision: MemoryRevision): TediMemoryBundleRow {
	const core = revision.key === "core/";
	const sections = core
		? TediCoreMemoryImportValueSchema.safeParse(revision.value)
		: null;
	const note = core
		? null
		: TediMemoryNoteImportValueSchema.safeParse(revision.value);
	const charCount = sections?.success
		? Object.values(sections.data).join("").length
		: (note?.data?.content.length ?? 0);
	if (
		sections?.success === false ||
		(charCount > TEDI_CORE_MEMORY_LIMIT && core) ||
		note?.success === false ||
		(!core &&
			(!TediMemoryNoteNameSchema.safeParse(revision.key).success ||
				revision.key !== revision.key.trim()))
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`Invalid tedi memory document: ${revision.key}`,
		);
	const texts = sections?.data
		? Object.values(sections.data)
		: note?.data
			? [note.data.description, note.data.content]
			: [];
	if (texts.some(memoryTextRefusal))
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`Content refused for tedi memory document: ${revision.key}`,
		);
	return {
		id: revision.revisionId,
		kind: core ? "core" : "note",
		name: core ? TEDI_CORE_MEMORY_NAME : revision.key,
		version: revision.revision,
		revision,
		sections: sections?.data ?? null,
		description: note?.data?.description ?? null,
		content: note?.data?.content ?? null,
		removed: revision.value === null,
		charCount,
		authorType: "user",
		authorId: revision.provenance.actor.id,
		changeSummary: "Imported memory revision",
		createdAt: revision.writtenAt,
	};
}

function duplicateDocument(error: unknown): boolean {
	return (
		error instanceof Error &&
		(/UNIQUE constraint failed: tedi_memory_documents\.organization_id|uq_tedi_memory_documents_version/.test(
			error.message,
		) ||
			duplicateDocument(error.cause))
	);
}

export const importBundle = authed.importBundle
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"An active organization owner or admin, or an agent on their sign-in, can import reviewed memory.",
			},
			"mcp:memory.admin",
		),
	)
	.handler(async ({ context, input }) => {
		const organizationId = requireOrgId(context);
		const subject =
			context.authType === "user" &&
			!context.externalAgentPrincipalId &&
			!context.browserAgentSeat
				? context.user?.sub
				: undefined;
		const member = subject
			? await getRequestOrganizationMembership(context, organizationId, subject)
			: null;
		if (
			!subject ||
			member?.status !== "active" ||
			(member.role !== "owner" && member.role !== "admin")
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Importing memory needs the sign-in of an organization owner or admin",
			);

		const actorId = member.userId ?? subject;
		const target = input.target;
		const tedi =
			target.kind === "tedi"
				? await getTediBySlug(context.db, organizationId, target.slug)
				: null;
		const scope =
			target.kind === "workspace"
				? { organizationId, workspaceId: target.workspaceId }
				: null;
		if (scope) {
			const workspace = await getOsWorkspace(context.db, scope);
			if (!workspace || workspace.status !== "active")
				throw createError(ErrorCodes.NOT_FOUND, "Active workspace not found");
			await assertOsWorkspaceVisible(context, workspace, undefined, {
				ownerOnly: true,
			});
		} else if (
			!tedi ||
			tedi.status !== "active" ||
			(tedi.scope === "personal" &&
				tedi.ownerUserId !== actorId &&
				tedi.ownerUserId !== subject)
		) {
			throw createError(ErrorCodes.NOT_FOUND, "Active tedi not found");
		}

		let revisions: MemoryRevision[];
		try {
			revisions = await prepareReviewedMemoryImport(input.bundle, {
				id: actorId,
				kind: "user",
				organizationId,
			});
		} catch (error) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				error instanceof Error ? error.message : "Invalid memory bundle",
			);
		}
		if (scope) {
			const { WORKSPACE_RUNTIME: runtime } = context.env as unknown as {
				WORKSPACE_RUNTIME?: {
					importMemoryRevisions(
						scope: { organizationId: string; workspaceId: string },
						revisions: MemoryRevision[],
					): Promise<{ conflict: string | null }>;
				};
			};
			if (!runtime)
				throw createError(
					ErrorCodes.SERVICE_UNAVAILABLE,
					"Workspace storage is unavailable",
				);
			const { conflict } = await runtime.importMemoryRevisions(
				scope,
				revisions,
			);
			if (conflict !== null)
				throw createError(
					ErrorCodes.CONFLICT,
					`Memory key already exists: ${conflict}`,
				);
		} else if (tedi) {
			try {
				const store = await tediMemoryStore(context, {
					organizationId,
					tediId: tedi.id,
				});
				await store({
					operation: "importBundle",
					input: revisions.map(tediDocument),
				});
			} catch (error) {
				if (duplicateDocument(error))
					throw createError(
						ErrorCodes.CONFLICT,
						"One or more memory keys already exist",
					);
				throw error;
			}
		}
		return { imported: revisions.length };
	});
