import { requireSavableText } from "../../lib/savable-text";
import { normalizeOsOutputInput } from "@tedix/api-contract/utils/os-output-input";
import { findKernelRuntimeRunForOutputRevision } from "@tedix/db/queries/kernel-run-lookups";
import { resolveKernelConversationAccess } from "../../kernel/conversation-access";
import { implement, ORPCError } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import {
	type OsOutput,
	type OsOutputContent,
	type OsOutputContentInput,
	type OsOutputKind,
	OsOutputContentSchema,
} from "@tedix/api-contract/schemas/os-output-content";
import {
	getOsOutput,
	type MoveOsOutputResult,
	moveOsOutput,
	listOsOutputRevisions,
	listOsOutputs,
	updateOsOutput,
} from "../../services/workspace-output-storage";
import {
	createOsOutput,
	createOsOutputRevision,
	getOsOutputRevision,
	getOsOutputRevisionByNumber,
} from "../../services/os-workspace-outputs";
import type { OsOutputRow } from "@tedix/db/tenant-store/outputs-schema";
import { parseOutputContentWithImages } from "../../services/os-output-assets";
import { mergeOsOutputAccessEnvelopes } from "@tedix/db/utils/os-output-access-envelope";
import {
	buildOsOutputLibrary,
	mapOsOutputRevisionRow,
	mapOsOutputRevisionMetadata,
	mapOsOutputRow,
	outputLibraryRowsFromIndex,
} from "../../services/os-output-library";
import type { OsOutputRevisionMetadataRow } from "@tedix/db/queries/durable-sqlite/os-output-revisions";
import { isOsWorkspaceVisibleTo } from "@tedix/db/queries/os-workspaces/workspaces";
import { listWorkspaceOutputIndexSheets } from "@tedix/db/queries/workspace-feed/read";
import {
	attachOutputEditor,
	setOutputEditorArchived,
} from "../../services/os-output-editor";
import { requireOrgId } from "../org-scope";
import { assertRowDependentsClear } from "../row-dependents";
import {
	outputMetadataChange,
	publishWorkspaceChangeSafely,
} from "../../services/workspace-feed";
import { AUTHZ, hasTedisReadAuthorization } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";
import { listOsShareSessionPeople } from "@tedix/db/queries/os-share-guests";
import { listTedixPeople } from "@tedix/db/queries/os-collaborators";
import { SHARE_SESSION_PRINCIPAL_KIND } from "../../lib/os-share-app-runtime";
import { resolveOsWorkspaceViewer } from "../../services/os-workspace-visibility";
import {
	queryDb,
	resolveCreator,
	resolveProducer,
} from "./workspace-request-context";
import { requireOutput, requireWorkspace } from "./workspace-guards";
import { revisionConflict } from "./workspace-errors";
import {
	resolveAccessEnvelope,
	resolveRevisionAccessEnvelope,
	canReadDerivedRevision,
	filterReadableListedOutputs,
	requireDerivedRevisionsAccess,
	readVisibleOutputRevision,
} from "./os-output-access";
import {
	mergeStaleSave,
	requireCurrentOutputRevision,
	outputsPatch,
	outputsChanges,
	outputsPatchSlides,
	outputsPatchDocument,
	outputsSetSheetRange,
} from "./os-output-edits";
import { outputsExport } from "./os-output-export";
import { outputsImage, outputsUploadImage } from "./os-output-images";
import {
	outputsPin,
	outputsSetFolder,
	outputsListFolders,
	outputsRenameFolder,
	outputsDeleteFolder,
} from "./os-output-folders";

const os = implement(osWorkspacesContract).$context<BaseContext>();
const authed = os.use(withAuth).use(osAudit(OS_WORKSPACES_AUDIT));
const readOs = authed.use(AUTHZ.osRead);
const authorOs = authed.use(AUTHZ.osAuthor);

const outputsList = readOs.outputs.list.handler(async ({ input, context }) => {
	const organizationId = requireOrgId(context);
	let mark = Date.now();
	const lap = (name: string) => {
		const now = Date.now();
		context.serverTiming?.push(`${name};dur=${now - mark}`);
		mark = now;
	};
	const workspace = input.workspaceId
		? await requireWorkspace(context, input.workspaceId)
		: undefined;
	lap("workspace");
	const viewer = await resolveOsWorkspaceViewer(context);
	lap("viewer");
	const rows = await listOsOutputs(
		queryDb(context),
		{ workspaceId: input.workspaceId, organizationId: organizationId },
		viewer,
		{
			kind: input.kind,
			status: input.status,
			limit: input.limit + 1,
			offset: input.offset,
		},
		workspace,
	);
	lap("query");
	const readable = await filterReadableListedOutputs(
		context,
		organizationId,
		rows.slice(0, input.limit),
	);
	lap("source-access");
	const truncated = rows.length > input.limit;
	return {
		items: readable.map(mapOsOutputRow),
		truncated,
		nextOffset: truncated ? input.offset + input.limit : null,
	};
});

const outputsLibrary = readOs.outputs.library.handler(
	async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		return buildOsOutputLibrary(queryDb(context), {
			organizationId,
			viewer: await resolveOsWorkspaceViewer(context),
			creator: resolveCreator(context),
			workspaceId: input.workspaceId,
			kind: input.kind,
			status: input.status,
			search: input.search,
			limit: input.limit,
			canReadRevision: (revision) => canReadDerivedRevision(context, revision),
		});
	},
);

/**
 * The empty body for a kind, used when a caller creates an artifact without
 * one.
 *
 * `content` used to be required, and that made the tool unusable from a chat
 * turn: its schema is a four-way discriminated union of nested block unions,
 * ~10KB projected, and a model asked to create a document would emit the
 * scalars and drop the one field it could not hold. The platform then refused
 * the whole call, so the commonest request a workspace gets -- "make me a
 * doc" -- failed at the first step while the identical call with a hand-built
 * body succeeded.
 *
 * An empty document, sheet, or presentation is a real artifact: it is what the
 * product creates when a person clicks New, and the granular tools
 * (patchDocument, setSheetRange) exist precisely to fill one. A VIDEO has no
 * empty form -- without a renderId it names nothing -- so it keeps its body
 * requirement and says why.
 */
function emptyOutputContent(kind: OsOutputKind): OsOutputContentInput {
	switch (kind) {
		case "document":
			return { kind: "document", blocks: [] };
		case "sheet":
			return { kind: "sheet", columns: [], rows: [] };
		case "presentation":
			return { kind: "presentation", slides: [] };
		case "video":
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"A video output needs an explicit content body naming its renderId; there is no empty video to create.",
			);
	}
}

function normalizeOutputBody(
	input: OsOutputContentInput | string,
): OsOutputContent {
	const parsed = OsOutputContentSchema.safeParse(normalizeOsOutputInput(input));
	if (!parsed.success) {
		const issue = parsed.error.issues[0];
		const field = ["content", ...(issue?.path ?? [])].join(".");
		// Blocks are rebuilt from rich text or Markdown, so a block the caller
		// never sent can be the one that does not fit. Name what they did send.
		const source =
			typeof input === "string"
				? "content (Markdown)"
				: input.kind === "document" && input.richText
					? "content.richText"
					: null;
		throw createError(
			ErrorCodes.BAD_REQUEST,
			source && issue?.path[0] === "blocks"
				? `${source} cannot be saved: the block built from it at ${field} is not valid (${issue.message}).`
				: `${field} is not valid: ${issue?.message ?? "it does not match the file format"}.`,
		);
	}
	return parsed.data;
}

const outputsCreate = authorOs.outputs.create.handler(
	async ({ input, context }) => {
		requireSavableText(input);
		let mark = performance.now();
		const lap = (name: string) => {
			const now = performance.now();
			context.serverTiming?.push(
				`output-${name};dur=${(now - mark).toFixed(1)}`,
			);
			mark = now;
		};
		const organizationId = requireOrgId(context);
		const content = normalizeOutputBody(
			input.content ?? emptyOutputContent(input.kind),
		);
		if (content.kind !== input.kind) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Content body is ${content.kind} but the output is declared ${input.kind}`,
			);
		}
		// Every file is kept by its workspace, so it must say which one.
		if (!input.workspaceId)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"workspaceId is required: every output belongs to a workspace",
			);
		const workspace = await requireWorkspace(context, input.workspaceId);
		lap("workspace");
		const creator = resolveCreator(context);
		const accessEnvelope = await resolveAccessEnvelope(context);
		lap("envelope");
		const now = new Date().toISOString();
		const outputId = crypto.randomUUID();
		const revisionId = crypto.randomUUID();
		const accountability = {
			organizationId,
			createdByKind: creator.kind,
			createdById: creator.id,
			createdAt: now,
		};
		const created = await createOsOutput(
			queryDb(context),
			{
				...accountability,
				id: outputId,
				workspaceId: input.workspaceId,
				kind: input.kind,
				title: input.title,
				status: "active",
				currentRevisionId: revisionId,
				updatedAt: now,
			},
			{
				...accountability,
				id: revisionId,
				outputId,
				revision: 1,
				content: JSON.stringify(content),
				note: input.note ?? null,
				...resolveProducer(context),
				accessEnvelope,
			},
		);
		// Every creator (people, agents, tedis, skills) lands here; the output
		// opens in its reusable editor gadget from the first read.
		lap("storage");
		await attachOutputEditor(
			context,
			created.output,
			workspace && {
				workspace,
				output: created.output,
				revision: created.revision,
			},
		);
		lap("editor");
		return {
			output: mapOsOutputRow(created.output),
			revision: mapOsOutputRevisionRow(created.revision),
		};
	},
);

/**
 * The people behind versions saved through a share link, keyed by the
 * version's `createdById`. Such a version is recorded under its share
 * session, which holds the email the visitor confirmed.
 */
async function shareLinkSavers(
	context: BaseContext,
	organizationId: string,
	revisions: readonly { createdByKind: string; createdById: string }[],
) {
	const prefix = `${SHARE_SESSION_PRINCIPAL_KIND}:`;
	const ids = revisions
		.filter(
			(revision) =>
				revision.createdByKind === "service" &&
				revision.createdById.startsWith(prefix),
		)
		.map((revision) => revision.createdById.slice(prefix.length));
	if (!ids.length)
		return new Map<string, { email: string; name: string | null }>();
	const people = await listOsShareSessionPeople(queryDb(context), {
		organizationId,
		sessionIds: ids,
	});
	return new Map(
		[...people].map(([sessionId, person]) => [`${prefix}${sessionId}`, person]),
	);
}

const outputsHistory = readOs.outputs.history.handler(
	async ({ input, context }) => {
		const output = await requireOutput(context, input.outputId);
		const scope = {
			organizationId: output.organizationId,
			outputId: output.id,
		};
		const selected = input.revisionId
			? await getOsOutputRevision(queryDb(context), {
					organizationId: output.organizationId,
					workspaceId: output.workspaceId ?? undefined,
					revisionId: input.revisionId,
				})
			: input.revision
				? await getOsOutputRevisionByNumber(queryDb(context), {
						...scope,
						revision: input.revision,
					})
				: null;
		const exact =
			selected?.outputId === output.id &&
			(!input.revision || input.revision === selected.revision)
				? selected
				: null;
		const pinned = Boolean(input.revision || input.revisionId);
		const rows = pinned
			? exact
				? [exact]
				: []
			: await listOsOutputRevisions(queryDb(context), scope, {
					limit: 50,
					beforeRevision: input.beforeRevision,
				});
		await requireDerivedRevisionsAccess(context, rows);
		const { factoryCardRevisionRequests } =
			await import("../../services/factory-card-revisions");
		const newest =
			output.kind === "sheet" && !pinned && !input.beforeRevision && rows[0]
				? await getOsOutputRevision(queryDb(context), {
						organizationId: output.organizationId,
						revisionId: rows[0].id,
					})
				: null;
		const pending = newest
			? await factoryCardRevisionRequests(
					context,
					mapOsOutputRevisionRow(newest),
				)
			: [];
		const people = await shareLinkSavers(context, output.organizationId, rows);
		const authors = new Map(
			(
				await listTedixPeople(
					queryDb(context),
					rows
						.filter((revision) => revision.createdByKind === "user")
						.map((revision) => revision.createdById),
				)
			).map((person) => [person.userId, person.name?.trim() || person.email]),
		);
		const callerId =
			context.authType === "user" ? context.user?.sub : undefined;
		const named = <
			Revision extends { createdByKind: string; createdById: string },
		>(
			revision: Revision,
		) => {
			const person = people.get(revision.createdById);
			if (person)
				return {
					...revision,
					savedBy: { through: "share_link" as const, ...person },
				};
			const name =
				revision.createdByKind === "user"
					? authors.get(revision.createdById)
					: undefined;
			return name
				? {
						...revision,
						author: { name, self: revision.createdById === callerId },
					}
				: revision;
		};
		return {
			revisions: exact
				? [named(mapOsOutputRevisionRow(exact))]
				: rows.map((row) => named(mapOsOutputRevisionMetadata(row))),
			nextBeforeRevision:
				!pinned && rows.length === 50 ? rows.at(-1)!.revision : null,
			pending,
		};
	},
);

/**
 * Reuse already-authorized workspaces to list current sheets from
 * `workspace_output_index` in one batched core query without waking
 * WorkspaceDO objects.
 */
export async function listVisibleWorkspaceSheets(
	context: BaseContext,
	workspaces: readonly {
		id: string;
		organizationId: string;
		visibility: "org" | "private";
		ownerUserId: string | null;
	}[],
	limit = 200,
) {
	const organizationId = requireOrgId(context);
	const viewer = await resolveOsWorkspaceViewer(context);
	const visibleIds: string[] = [];
	for (const workspace of workspaces) {
		if (workspace.organizationId !== organizationId)
			throw createError(ErrorCodes.NOT_FOUND, "OS workspace not found");
		if (isOsWorkspaceVisibleTo(workspace, viewer))
			visibleIds.push(workspace.id);
	}
	const indexed = await listWorkspaceOutputIndexSheets(
		queryDb(context),
		{ organizationId, workspaceIds: visibleIds },
		limit,
	);
	const byWorkspace = new Map<
		string,
		{
			items: OsOutput[];
			revisions: Map<string, OsOutputRevisionMetadataRow>;
			truncated: boolean;
		}
	>();
	for (const workspaceId of visibleIds) {
		const entry = indexed.get(workspaceId) ?? { items: [], truncated: false };
		const items: OsOutput[] = [];
		const revisions = new Map<string, OsOutputRevisionMetadataRow>();
		for (const row of entry.items) {
			const mapped = outputLibraryRowsFromIndex({
				index: row,
				uploadedFile: null,
				workspace: null,
			});
			items.push(mapOsOutputRow(mapped.output));
			revisions.set(mapped.output.id, mapped.revision);
		}
		byWorkspace.set(workspaceId, {
			items,
			revisions,
			truncated: entry.truncated,
		});
	}
	return byWorkspace;
}

const outputsGet = readOs.outputs.get.handler(async ({ input, context }) => {
	const output = await requireOutput(
		context,
		input.outputId,
		"outputs.read",
		input.workspaceId,
	);
	const mapped = mapOsOutputRow(output);
	const currentRevision = await readVisibleOutputRevision(context, mapped);
	const candidate = hasTedisReadAuthorization(context)
		? await findKernelRuntimeRunForOutputRevision(queryDb(context), {
				organizationId: output.organizationId,
				outputId: output.id,
				revisionId: currentRevision.id,
			})
		: null;
	const access = candidate
		? await resolveKernelConversationAccess(context.db, {
				organizationId: output.organizationId,
				conversationId: candidate.conversationId,
				descopeUserId: context.descopeUserId ?? context.user?.sub ?? null,
				required: "read",
			})
		: null;
	return {
		output: mapped,
		currentRevision,
		authoringHomeRun:
			candidate && access?.allowed ? { runId: candidate.id } : null,
	};
});

/** Publish a metadata-only change (rename, move, archive, restore) for the current revision. */
async function publishOutputMetadataChange(
	context: BaseContext,
	row: OsOutputRow,
): Promise<void> {
	const db = queryDb(context);
	const [current] = await listOsOutputRevisions(
		db,
		{ organizationId: row.organizationId, outputId: row.id },
		{ limit: 1 },
	);
	if (!current) return;
	// The file's own change time: the workspace store publishes the same change
	// at that moment, and the activity list shows the two as one line.
	await publishWorkspaceChangeSafely(
		{ db, queue: context.env.AUTOMATION_EVENTS },
		outputMetadataChange(row, current, resolveCreator(context), row.updatedAt),
	);
}

const outputsRename = authorOs.outputs.rename.handler(
	async ({ input, context }) => {
		requireSavableText(input);
		const output = await requireOutput(context, input.outputId);
		const row = await updateOsOutput(
			queryDb(context),
			{
				organizationId: output.organizationId,
				workspaceId: context.workspaceFileSourceId,
				outputId: output.id,
			},
			{ title: input.title },
		);
		if (!row) throw createError(ErrorCodes.NOT_FOUND, "OS output not found");
		await publishOutputMetadataChange(context, row);
		return { output: mapOsOutputRow(row) };
	},
);

/** Each reason a file was not moved, in words the caller can act on. */
function moveRefusal(
	reason: Extract<MoveOsOutputResult, { ok: false }>["reason"],
) {
	switch (reason) {
		case "not_found":
			return createError(
				ErrorCodes.NOT_FOUND,
				"The file is no longer in its workspace: it was deleted or already moved. Read it again to see where it is.",
			);
		case "conflict":
			return createError(
				ErrorCodes.CONFLICT,
				"Another move of this file is still in progress. Wait for it to finish, then read the file to see which workspace it is in.",
			);
		case "source_not_ready":
			return createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"The file has no workspace, so it cannot be moved.",
			);
	}
}

const outputsMove = authorOs.outputs.move.handler(
	async ({ input, context }) => {
		const output = await requireOutput(context, input.outputId);
		const target = await requireWorkspace(context, input.workspaceId).catch(
			(error: unknown) => {
				// A missing workspace and one the caller cannot open answer alike,
				// so the answer does not reveal which workspaces exist.
				if (error instanceof ORPCError && error.code === ErrorCodes.NOT_FOUND)
					throw createError(
						ErrorCodes.NOT_FOUND,
						"The target workspace was not found, or you cannot open it. The file was not moved.",
					);
				throw error;
			},
		);
		if (output.workspaceId === target.id)
			return { output: mapOsOutputRow(output), previousWorkspaceId: target.id };
		let moved;
		try {
			moved = await moveOsOutput(queryDb(context), output, target.id);
		} catch (error) {
			// The store keeps a started move and finishes it on its own or on
			// the next request, so the file may be in either workspace.
			console.error("OS output move did not finish", error);
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"The move did not finish. Read the file to see which workspace it is in, then move it again if needed.",
			);
		}
		if (!moved.ok) throw moveRefusal(moved.reason);
		const row = moved.output;
		await publishOutputMetadataChange(context, row);
		// Editor bindings are per workspace; the target needs its own.
		await attachOutputEditor(context, row);
		return {
			output: mapOsOutputRow(row),
			previousWorkspaceId: output.workspaceId,
		};
	},
);

/** The title a copy gets when the caller names none, kept within the title limit. */
function copyTitle(title: string): string {
	const suffix = " copy";
	return `${title.slice(0, 120 - suffix.length).trimEnd()}${suffix}`;
}

const outputsDuplicate = authorOs.outputs.duplicate.handler(
	async ({ input, context }) => {
		requireSavableText(input);
		const source = await requireOutput(context, input.outputId);
		const workspace = source.workspaceId
			? await requireWorkspace(context, source.workspaceId)
			: undefined;
		const current = await requireCurrentOutputRevision(context, source);
		// A copy is new bytes of the same sources: it needs what the revision
		// it was made from needs, plus whatever its author adds.
		const sourceEnvelope = await resolveRevisionAccessEnvelope(
			context,
			current,
		);
		const accessEnvelope = mergeOsOutputAccessEnvelopes(
			sourceEnvelope ? JSON.stringify(sourceEnvelope) : null,
			await resolveAccessEnvelope(context),
		);
		// Stored images belong to one file. Embedding them here lets the copy
		// store its own, so neither file depends on the other.
		const content = await parseOutputContentWithImages(current);
		const creator = resolveCreator(context);
		const now = new Date().toISOString();
		const outputId = crypto.randomUUID();
		const revisionId = crypto.randomUUID();
		const accountability = {
			organizationId: source.organizationId,
			createdByKind: creator.kind,
			createdById: creator.id,
			createdAt: now,
		};
		const created = await createOsOutput(
			queryDb(context),
			{
				...accountability,
				id: outputId,
				workspaceId: source.workspaceId,
				kind: source.kind,
				title: input.title ?? copyTitle(source.title),
				status: "active",
				currentRevisionId: revisionId,
				updatedAt: now,
			},
			{
				...accountability,
				id: revisionId,
				outputId,
				revision: 1,
				content: JSON.stringify(content),
				note: `Copy of “${source.title}”`,
				...resolveProducer(context),
				accessEnvelope,
			},
		);
		await attachOutputEditor(
			context,
			created.output,
			workspace && {
				workspace,
				output: created.output,
				revision: created.revision,
			},
		);
		return {
			output: mapOsOutputRow(created.output),
			revision: mapOsOutputRevisionRow(created.revision),
		};
	},
);

const outputsRevise = authorOs.outputs.revise.handler(
	async ({ input, context }) => {
		requireSavableText(input);
		const output = await requireOutput(context, input.outputId);
		if (
			input.expectedWorkspaceId !== undefined &&
			input.expectedWorkspaceId !== output.workspaceId
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"This file moved to another workspace. Reopen it before saving.",
			);
		const base = await requireCurrentOutputRevision(context, output);
		if (input.expectedRevisionId && input.expectedRevisionId !== base.id)
			throw revisionConflict(
				"Output",
				input.expectedRevision ?? 0,
				base.revision,
			);
		let content = normalizeOutputBody(input.content);
		if (content.kind !== output.kind) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Content body is ${content.kind} but the output is ${output.kind}`,
			);
		}
		const creator = resolveCreator(context);
		const accessEnvelope = await resolveAccessEnvelope(context);
		const db = queryDb(context);
		let expectedRevision =
			input.expectedRevision ??
			(input.expectedRevisionId ? base.revision : undefined);
		let note = input.note ?? null;
		if (
			expectedRevision !== undefined &&
			expectedRevision < base.revision &&
			!input.expectedRevisionId
		) {
			const merged = await mergeStaleSave(
				context,
				output,
				base,
				expectedRevision,
				content,
				accessEnvelope,
			);
			if (merged) {
				content = merged;
				note = `${note ?? "Saved"} · merged with revision ${base.revision}`;
				expectedRevision = base.revision;
			}
		}
		const revisionId = crypto.randomUUID();
		const result = await createOsOutputRevision(db, {
			id: revisionId,
			organizationId: output.organizationId,
			outputId: output.id,
			expectedWorkspaceId: input.expectedWorkspaceId,
			content: JSON.stringify(content),
			note,
			createdByKind: creator.kind,
			createdById: creator.id,
			...resolveProducer(context),
			accessEnvelope,
			expectedRevision,
		});
		if (!result.ok) {
			if (result.reason === "output_not_found") {
				throw createError(ErrorCodes.NOT_FOUND, "OS output not found");
			}
			const [latest] = await listOsOutputRevisions(
				db,
				{ organizationId: output.organizationId, outputId: output.id },
				{ limit: 1 },
			);
			throw revisionConflict(
				"Output",
				input.expectedRevision ?? 0,
				latest?.revision ?? null,
			);
		}
		const advanced = await getOsOutput(db, {
			organizationId: output.organizationId,
			outputId: output.id,
		});
		return {
			// The store keeps the current revision when the body equals it, and
			// answers with that revision instead of the one asked for here.
			status:
				result.revision.id === revisionId
					? ("saved" as const)
					: ("unchanged" as const),
			output: mapOsOutputRow(advanced ?? output),
			revision: mapOsOutputRevisionRow(result.revision),
		};
	},
);

const outputsArchive = authorOs.outputs.archive.handler(
	async ({ input, context }) => {
		const output = await requireOutput(context, input.outputId);
		await assertRowDependentsClear(
			context,
			{
				kind: "output",
				id: output.id,
				orgId: output.organizationId,
				noun: "output",
				action: "archived",
			},
			input.acknowledgeDependents,
			queryDb(context),
		);
		const row = await updateOsOutput(
			queryDb(context),
			{
				organizationId: output.organizationId,
				workspaceId: context.workspaceFileSourceId,
				outputId: output.id,
			},
			{ status: "archived" },
		);
		if (!row) {
			throw createError(ErrorCodes.NOT_FOUND, "OS output not found");
		}
		await setOutputEditorArchived(context, row, true);
		await publishOutputMetadataChange(context, row);
		return { output: mapOsOutputRow(row) };
	},
);

const outputsRestore = authorOs.outputs.restore.handler(
	async ({ input, context }) => {
		const output = await requireOutput(context, input.outputId);
		if (output.status === "active") return { output: mapOsOutputRow(output) };
		const row = await updateOsOutput(
			queryDb(context),
			{
				organizationId: output.organizationId,
				workspaceId: context.workspaceFileSourceId,
				outputId: output.id,
			},
			{ status: "active" },
		);
		if (!row) {
			throw createError(ErrorCodes.NOT_FOUND, "OS output not found");
		}
		await setOutputEditorArchived(context, row, false);
		await publishOutputMetadataChange(context, row);
		return { output: mapOsOutputRow(row) };
	},
);

export const osOutputProcedures = {
	history: outputsHistory,
	list: outputsList,
	library: outputsLibrary,
	create: outputsCreate,
	get: outputsGet,
	image: outputsImage,
	uploadImage: outputsUploadImage,
	rename: outputsRename,
	move: outputsMove,
	pin: outputsPin,
	setFolder: outputsSetFolder,
	listFolders: outputsListFolders,
	renameFolder: outputsRenameFolder,
	deleteFolder: outputsDeleteFolder,
	duplicate: outputsDuplicate,
	revise: outputsRevise,
	patch: outputsPatch,
	changes: outputsChanges,
	patchDocument: outputsPatchDocument,
	patchSlides: outputsPatchSlides,
	setSheetRange: outputsSetSheetRange,
	export: outputsExport,
	archive: outputsArchive,
	restore: outputsRestore,
};
