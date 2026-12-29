/**
 * A tedi's own memory. The tedi runtime reads and edits the calling tedi's
 * memory with the narrow `tedi:memory` right; a person who may change tedis
 * reads the history and restores a version.
 */

import { implement } from "@orpc/server";
import { tediMemoryContract } from "@tedix/api-contract/contracts/tedi-memory";
import { TEDI_MEMORY_SCOPE } from "@tedix/api-contract/schemas/tedi-memory";
import { TEDI_CORE_MEMORY_NAME } from "@tedix/db/queries/tedi-memory/documents";
import { exportMemoryBundle } from "@tedix/agent-governance/memory-transfer";
import {
	getTediByIdForOrganization,
	getTediBySlug,
} from "@tedix/db/queries/tedi-reads";
import {
	TediMemoryAdapter,
	TediMemoryRevisionError,
	tediMemoryKey,
} from "@tedix/db/queries/tedi-memory-adapter";
import {
	reviewTediMemoryRevision,
	rollbackTediMemoryRevision,
} from "../../services/tedi-memory-binding";
import { auditActor } from "../audit-helpers";
import {
	coreMemoryView,
	editTediCoreMemory,
	readTediCoreMemory,
	readTediMemoryNote,
	writeTediMemoryNote,
	restoreTediCoreMemoryVersion,
	type TediMemoryAuthor,
	type TediMemoryScope,
} from "../../services/tedi-memory";
import { organizationTediChat } from "../../services/chat-memory-reader";
import { tediMemoryStore } from "../../services/tedi-memory-store";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { withAuthorization } from "../orpc-authorization";

const os = implement(tediMemoryContract).$context<BaseContext>().use(withAuth);
const readOs = os.use(
	withAuthorization("tedis:read", "mcp:memory.read", TEDI_MEMORY_SCOPE),
);
const writeOs = os.use(
	withAuthorization("tedis:update", "mcp:memory.write", TEDI_MEMORY_SCOPE),
);
/** History and restore are for a person or a key that may change tedis. */
const ownerOs = os.use(withAuthorization("tedis:update", "mcp:memory.write"));

/**
 * The memory this caller may touch. A tedi reaches only its own; everyone
 * else reaches the tedis of their organization. A tedi of another
 * organization looks the same as one that does not exist.
 */
async function memoryScope(
	context: BaseContext,
	tediId: string,
): Promise<TediMemoryScope> {
	const organizationId = requireOrgId(context, "tedi memory");
	if (context.tediId && context.tediId !== tediId)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"A tedi can only use its own memory",
		);
	if (!(await getTediByIdForOrganization(context.db, tediId, organizationId)))
		throw createError(ErrorCodes.NOT_FOUND, "Tedi not found");
	return { organizationId, tediId };
}

function author(
	context: BaseContext,
	origin?: "conversation" | "reflection",
): TediMemoryAuthor {
	if (context.tediId)
		return {
			type: origin === "reflection" ? "reflection" : "tedi",
			id: context.tediId,
		};
	return { type: "user", id: context.userId ?? context.authType ?? "api" };
}

function personOnly(context: BaseContext) {
	if (context.tediId)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only a person who may change this tedi can do this",
		);
}

/**
 * This memory is read in every conversation with the tedi, so a chat only some
 * people can open does not write to it. What is said there is remembered for
 * that chat.
 */
const CHAT_KEEPS_ITS_MEMORY =
	"Not everyone who talks to you can open this chat, and this memory is used with all of them. Nothing was changed. What you learn here is remembered for this chat.";

const readCore = readOs.readCore.handler(async ({ input, context }) => {
	const scope = await memoryScope(context, input.tediId);
	return readTediCoreMemory(await tediMemoryStore(context, scope), scope);
});

const editCore = writeOs.editCore.handler(async ({ input, context }) => {
	const scope = await memoryScope(context, input.tediId);
	const store = await tediMemoryStore(context, scope);
	if (await organizationTediChat(context, input.tediId))
		return {
			status: "refused" as const,
			reason: CHAT_KEEPS_ITS_MEMORY,
			memory: await readTediCoreMemory(store, scope),
		};
	return editTediCoreMemory(store, scope, author(context, input.origin), input);
});

const readNote = readOs.readNote.handler(async ({ input, context }) => {
	const scope = await memoryScope(context, input.tediId);
	const note = await readTediMemoryNote(
		await tediMemoryStore(context, scope),
		scope,
		input.name,
	);
	if (!note) throw createError(ErrorCodes.NOT_FOUND, "No note with that name");
	return note;
});

const writeNote = writeOs.writeNote.handler(async ({ input, context }) => {
	const scope = await memoryScope(context, input.tediId);
	if (await organizationTediChat(context, input.tediId))
		return { status: "refused" as const, reason: CHAT_KEEPS_ITS_MEMORY };
	return writeTediMemoryNote(
		await tediMemoryStore(context, scope),
		scope,
		author(context, input.origin),
		input,
	);
});

const listCoreVersions = ownerOs.listCoreVersions.handler(
	async ({ input, context }) => {
		personOnly(context);
		const scope = await memoryScope(context, input.tediId);
		const store = await tediMemoryStore(context, scope);
		const rows = await store({
			operation: "versions",
			input: {
				kind: "core",
				name: TEDI_CORE_MEMORY_NAME,
				limit: input.limit ?? 20,
			},
		});
		return {
			versions: rows.map((row) => {
				const view = coreMemoryView(scope.tediId, row);
				return {
					version: row.version,
					sections: view.sections,
					usedChars: view.usedChars,
					changedBy: { type: row.authorType, id: row.authorId },
					change: row.changeSummary,
					createdAt: row.createdAt,
				};
			}),
		};
	},
);

const restoreCoreVersion = ownerOs.restoreCoreVersion.handler(
	async ({ input, context }) => {
		personOnly(context);
		const scope = await memoryScope(context, input.tediId);
		const result = await restoreTediCoreMemoryVersion(
			await tediMemoryStore(context, scope),
			scope,
			author(context),
			input.version,
		);
		if (!result)
			throw createError(ErrorCodes.NOT_FOUND, "That version is not kept");
		if (result.status === "refused")
			throw createError(ErrorCodes.CONFLICT, result.reason ?? "Not restored");
		return result.memory;
	},
);

async function revisionDocument(
	context: BaseContext,
	input: { tediId: string; name?: string },
) {
	personOnly(context);
	const scope = await memoryScope(context, input.tediId);
	return {
		...scope,
		kind: input.name === undefined ? ("core" as const) : ("note" as const),
		name: input.name ?? TEDI_CORE_MEMORY_NAME,
	};
}

const listRevisions = ownerOs.listRevisions.handler(
	async ({ input, context }) => {
		const document = await revisionDocument(context, input);
		const adapter = new TediMemoryAdapter(
			await tediMemoryStore(context, document),
			document,
		);
		const history = await adapter.history(
			tediMemoryKey(document.kind, document.name),
		);
		return { revisions: history.reverse() };
	},
);

const exportBundle = ownerOs.exportBundle.handler(
	async ({ input, context }) => {
		personOnly(context);
		const organizationId = requireOrgId(context, "tedi memory");
		const tedi =
			(await getTediByIdForOrganization(
				context.db,
				input.tedi,
				organizationId,
			)) ?? (await getTediBySlug(context.db, organizationId, input.tedi));
		if (!tedi) throw createError(ErrorCodes.NOT_FOUND, "Tedi not found");
		const scope = { organizationId, tediId: tedi.id };
		return exportMemoryBundle(
			new TediMemoryAdapter(await tediMemoryStore(context, scope), scope),
		);
	},
);

const reviewRevision = ownerOs.reviewRevision.handler(
	async ({ input, context }) => {
		const document = await revisionDocument(context, input);
		const { actorId: id, actorType: kind } = auditActor(context);
		try {
			return await reviewTediMemoryRevision(
				await tediMemoryStore(context, document),
				document,
				{ id, kind, organizationId: document.organizationId },
				input.revisionId,
				input.decision,
			);
		} catch (error) {
			if (error instanceof TediMemoryRevisionError)
				throw createError(error.code, error.message);
			throw error;
		}
	},
);

const rollbackRevision = ownerOs.rollbackRevision.handler(
	async ({ input, context }) => {
		const document = await revisionDocument(context, input);
		const { actorId: id, actorType: kind } = auditActor(context);
		try {
			return await rollbackTediMemoryRevision(
				await tediMemoryStore(context, document),
				document,
				{ id, kind, organizationId: document.organizationId },
				input.revisionId,
			);
		} catch (error) {
			if (error instanceof TediMemoryRevisionError)
				throw createError(error.code, error.message);
			throw error;
		}
	},
);

export const tediMemoryContractRouter = os.router({
	readCore,
	editCore,
	readNote,
	writeNote,
	listCoreVersions,
	restoreCoreVersion,
	listRevisions,
	exportBundle,
	reviewRevision,
	rollbackRevision,
});
