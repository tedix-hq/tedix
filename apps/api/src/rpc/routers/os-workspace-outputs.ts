import { requireSavableText } from "../../lib/savable-text";
import { continuesOutputAutosaveBurst } from "@tedix/api-contract/utils/os-output-autosave";
import {
	OS_OUTPUT_AUTOSAVE_NOTE,
	OS_SHEET_MAX_ROWS,
} from "@tedix/api-contract/utils/os-output-limits";
import {
	applyPresentationPatch,
	projectPresentationDeck,
} from "@tedix/api-contract/utils/presentation-patch";
import { applyDocumentBlockPatch } from "@tedix/api-contract/utils/document-patch";
import { blocksFromRichText } from "@tedix/api-contract/utils/os-document";
import { normalizeOsOutputInput } from "@tedix/api-contract/utils/os-output-input";
import {
	applyOutputPatch,
	diffOutputContent,
	OutputPatchError,
} from "@tedix/api-contract/utils/output-patch";
import { applySheetRange } from "@tedix/api-contract/utils/sheet-range";
import { mergeOutputContent } from "@tedix/api-contract/utils/output-merge";
import { getSkillRun } from "@tedix/db/queries/skill-runs";
import {
	getOrganizationProfile,
	getOrganizationOsTheme,
} from "@tedix/db/queries/organizations";
import type { PresentationAppearance } from "@tedix/api-contract/utils/presentation-style";
import { findKernelRuntimeRunForOutputRevision } from "@tedix/db/queries/kernel-runtime-runs";
import { resolveKernelConversationAccess } from "../../kernel/conversation-access";
import { implement, ORPCError } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import {
	type OsOutput,
	type OsOutputContent,
	type OsOutputContentInput,
	type OsOutputExportFormat,
	type OsOutputKind,
	type OsOutputRevision,
	type OsRichTextNode,
	OS_OUTPUT_EXPORT_FORMAT_KINDS,
	OsOutputContentSchema,
	type OsDerivedAccessEnvelope,
	OsDerivedAccessEnvelopeSchema,
} from "@tedix/api-contract/schemas/os-workspaces";
import { getOsGadgetExecutionByRunId } from "@tedix/db/queries/os-workspaces/executions";
import {
	deleteOsOutputFolder,
	getOsOutput,
	listOsOutputFolders,
	type MoveOsOutputResult,
	moveOsOutput,
	listOsOutputRevisions,
	listOsOutputs,
	renameOsOutputFolder,
	updateOsOutput,
} from "../../services/workspace-output-storage";
import {
	createOsOutput,
	createOsOutputRevision,
	getOsOutputRevision,
	getOsOutputRevisionByNumber,
	migrateStoredOutputRevision,
	readStoredOutputRevision,
} from "../../services/os-workspace-outputs";
import type {
	OsOutputRevisionRow,
	OsOutputRow,
} from "@tedix/db/tenant-store/outputs-schema";
import {
	isUsableScreenshot,
	runBrowserQuickAction,
} from "../../integrations/browser-run/client";
import {
	fetchOsExportImage,
	inlineOsExportImages,
	inlineOsOutputAssets,
	type OsExportAssetReader,
} from "../../lib/os-export-images";
import { outputAssetDigest } from "@tedix/api-contract/utils/os-output-assets";
import {
	outputAssetReader,
	parseOutputContentWithImages,
	readOutputAsset,
	storeOutputAsset,
} from "../../services/os-output-assets";
import { mergeOsOutputAccessEnvelopes } from "@tedix/db/utils/os-output-access-envelope";
import {
	OS_EXPORT_RESOURCE_WAIT,
	renderOsOutputHtml,
} from "../../lib/os-output-html";
import {
	buildOsOutputLibrary,
	mapOsOutputRevisionRow,
	mapOsOutputRevisionMetadata,
	mapOsOutputRow,
	outputLibraryRowsFromIndex,
} from "../../services/os-output-library";
import { hydrateOutputRevision } from "../../services/os-output-revision-body-store";
import type { OsOutputRevisionMetadataRow } from "@tedix/db/queries/durable-sqlite/os-outputs";
import { isOsWorkspaceVisibleTo } from "@tedix/db/queries/os-workspaces/workspaces";
import { listWorkspaceOutputIndexSheets } from "@tedix/db/queries/workspace-feed/read";
import {
	authorizeDerivedOutputSources,
	parseDerivedAccessEnvelope,
} from "../../services/os-derived-resource-access";
import {
	attachOutputEditor,
	setOutputEditorArchived,
} from "../../services/os-output-editor";
import { saveSheetCellPatch } from "../../services/os-sheet-cell-patch";
import {
	editableStoredContent,
	EMPTY_OUTPUT_ACCESS_ENVELOPE,
	OUTPUT_PROJECTIONS,
	osOutputChangesSince,
	saveOsOutputPatch,
} from "../../services/os-output-patch";
import { requireOrgId } from "../org-scope";
import { assertRowDependentsClear } from "../row-dependents";
import {
	outputMetadataChange,
	publishWorkspaceChangeSafely,
} from "../../services/workspace-feed";
import { AUTHZ, hasTedisReadAuthorization } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { OS_WORKSPACES_AUDIT, osAudit } from "../os-audit";
import { listOsShareSessionPeople } from "@tedix/db/queries/os-shares";
import { listTedixPeople } from "@tedix/db/queries/os-collaborators";
import { SHARE_SESSION_PRINCIPAL_KIND } from "../../lib/os-share-app-runtime";
import { resolveOsWorkspaceViewer } from "../../services/os-workspace-visibility";
import {
	queryDb,
	requireOutput,
	requireWorkspace,
	revisionConflict,
	resolveCreator,
	resolveProducer,
} from "./os-workspaces-shared";

const os = implement(osWorkspacesContract).$context<BaseContext>();
const authed = os.use(withAuth).use(osAudit(OS_WORKSPACES_AUDIT));
const readOs = authed.use(AUTHZ.osRead);
const authorOs = authed.use(AUTHZ.osAuthor);

const EMPTY_ACCESS_ENVELOPE = EMPTY_OUTPUT_ACCESS_ENVELOPE;

/**
 * Envelope for a revision authored by a governed run.
 *
 * The run row's `resourceAccessEnvelope` is where the API admits workspace
 * resource grants to a background run ("workflow params cannot establish
 * credential authority"), and every credential or resource release to that
 * run requires the envelope to name the source (`credentials-tedi`,
 * `os-workspace-resource-read-authority`). A run this organization knows
 * whose row carries no envelope, and whose Gadget execution carries none,
 * therefore drew on no workspace resource; its faithful envelope is the same
 * empty one a human author gets. Null stays reserved for an unverifiable
 * producer: a run id this organization and environment do not know, or an
 * envelope that no longer parses.
 */
async function resolveRunAccessEnvelope(
	context: BaseContext,
	input: { organizationId: string; skillRunId: string },
): Promise<string | null> {
	const execution = await getOsGadgetExecutionByRunId(queryDb(context), {
		organizationId: input.organizationId,
		runId: input.skillRunId,
	});
	const run = await getSkillRun(
		context.db,
		input.skillRunId,
		input.organizationId,
		context.env.ENVIRONMENT,
	);
	if (!run && !execution) return null;

	try {
		const rawEnvelope =
			run?.resourceAccessEnvelope ??
			(execution?.resourceAccessEnvelope
				? JSON.parse(execution.resourceAccessEnvelope)
				: null);
		if (!rawEnvelope) return run ? EMPTY_ACCESS_ENVELOPE : null;
		const parsed = OsDerivedAccessEnvelopeSchema.safeParse(rawEnvelope);
		return parsed.success ? JSON.stringify(parsed.data) : null;
	} catch {
		return null;
	}
}

async function resolveAccessEnvelope(
	context: BaseContext,
): Promise<string | null> {
	const producer = resolveProducer(context);
	if (!producer.skillRunId) return EMPTY_ACCESS_ENVELOPE;
	return resolveRunAccessEnvelope(context, {
		organizationId: requireOrgId(context),
		skillRunId: producer.skillRunId,
	});
}

/**
 * The viewer requirements a stored revision carries. A revision written
 * before run-authored envelopes defaulted to empty holds null next to its
 * `skillRunId`; it is re-derived from the run exactly as a new write would be,
 * so a legacy row is readable precisely when the run it names admitted no
 * source the viewer must hold.
 */
async function resolveRevisionAccessEnvelope(
	context: BaseContext,
	revision: Omit<OsOutputRevisionRow, "content">,
): Promise<OsDerivedAccessEnvelope | null> {
	const stored = parseDerivedAccessEnvelope(revision.accessEnvelope);
	if (stored || !revision.skillRunId) return stored;
	return parseDerivedAccessEnvelope(
		await resolveRunAccessEnvelope(context, {
			organizationId: revision.organizationId,
			skillRunId: revision.skillRunId,
		}),
	);
}

async function canReadDerivedRevision(
	context: BaseContext,
	revision: Omit<OsOutputRevisionRow, "content">,
): Promise<boolean> {
	const accessEnvelope = await resolveRevisionAccessEnvelope(context, revision);
	return Boolean(
		accessEnvelope &&
		(await authorizeDerivedOutputSources(context, {
			organizationId: revision.organizationId,
			accessEnvelope,
		})),
	);
}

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
	return {
		items: rows.slice(0, input.limit).map(mapOsOutputRow),
		truncated: rows.length > input.limit,
		nextOffset: rows.length > input.limit ? input.offset + input.limit : null,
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

async function requireDerivedRevisionAccess(
	context: BaseContext,
	revision: Omit<OsOutputRevisionRow, "content">,
): Promise<void> {
	if (!(await canReadDerivedRevision(context, revision))) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Output source access is unavailable",
		);
	}
}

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
		for (const revision of rows)
			await requireDerivedRevisionAccess(context, revision);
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

/**
 * Reuse a caller-authorized inventory row; source access is still checked on
 * its revision. When an indexed revision row with an R2 pointer is supplied,
 * hydrate its immutable body directly from R2 without waking WorkspaceDO.
 */
export async function readVisibleOutputRevision(
	context: BaseContext,
	output: Pick<
		OsOutput,
		"id" | "organizationId" | "workspaceId" | "currentRevisionId"
	>,
	indexedRevision?: OsOutputRevisionMetadataRow,
) {
	if (output.organizationId !== requireOrgId(context) || !output.workspaceId)
		throw createError(ErrorCodes.NOT_FOUND, "OS output not found");
	if (
		indexedRevision &&
		indexedRevision.organizationId === output.organizationId &&
		indexedRevision.outputId === output.id &&
		indexedRevision.id === output.currentRevisionId
	) {
		await requireDerivedRevisionAccess(context, indexedRevision);
		if (indexedRevision.bodyR2Key && indexedRevision.contentSha256) {
			const hydrated = await hydrateOutputRevision(
				await migrateStoredOutputRevision(
					queryDb(context),
					{ ...indexedRevision, content: "" },
					output.workspaceId,
					context.env?.R2_BUCKET,
				),
				context.env?.R2_BUCKET,
			);
			return mapOsOutputRevisionRow(hydrated);
		}
	}
	const currentRevision = await getOsOutputRevision(queryDb(context), {
		organizationId: output.organizationId,
		workspaceId: output.workspaceId,
		revisionId: output.currentRevisionId,
	});
	if (!currentRevision || currentRevision.outputId !== output.id) {
		throw createError(
			ErrorCodes.INTERNAL_SERVER_ERROR,
			"OS output current revision was not readable",
		);
	}
	await requireDerivedRevisionAccess(context, currentRevision);
	return mapOsOutputRevisionRow(currentRevision);
}

const outputsGet = readOs.outputs.get.handler(async ({ input, context }) => {
	const output = await requireOutput(context, input.outputId, "outputs.read");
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

/**
 * A save made from an older revision: merge it with what was saved since,
 * when both edited different parts. Returns null when the edits overlap or the
 * merge cannot be proven safe, and the caller answers with the usual conflict.
 * The current revision must carry the same source requirements as this write,
 * so a merge never moves content out from behind a stricter access check.
 */
async function mergeStaleSave(
	context: BaseContext,
	output: OsOutputRow,
	current: OsOutputRevisionRow,
	startedFrom: number,
	mine: OsOutputContent,
	accessEnvelope: string | null,
): Promise<OsOutputContent | null> {
	if (current.accessEnvelope !== accessEnvelope) return null;
	const started = await getOsOutputRevisionByNumber(queryDb(context), {
		organizationId: output.organizationId,
		outputId: output.id,
		revision: startedFrom,
	});
	if (!started || !(await canReadDerivedRevision(context, started)))
		return null;
	const base = OsOutputContentSchema.safeParse(JSON.parse(started.content));
	const theirs = OsOutputContentSchema.safeParse(JSON.parse(current.content));
	if (!base.success || !theirs.success) return null;
	const merged = mergeOutputContent(base.data, mine, theirs.data, {
		documentBlocks: blocksFromRichText,
		presentationSlides: projectPresentationDeck,
	});
	if (!merged.ok) return null;
	const checked = OsOutputContentSchema.safeParse(merged.content);
	return checked.success ? checked.data : null;
}

/** Load the revision an output's current pointer names, or fail loudly. */
async function requireCurrentOutputRevision(
	context: BaseContext,
	output: OsOutputRow,
	lap?: (stage: string) => void,
	readBody = true,
): Promise<OsOutputRevisionRow> {
	const revision = output.currentRevisionId
		? await (readBody ? getOsOutputRevision : readStoredOutputRevision)(
				queryDb(context),
				{
					organizationId: output.organizationId,
					workspaceId: output.workspaceId ?? undefined,
					revisionId: output.currentRevisionId,
				},
				undefined,
				lap,
			)
		: undefined;
	lap?.("loadBodyMs");
	if (!revision) {
		throw createError(
			ErrorCodes.INTERNAL_SERVER_ERROR,
			"OS output current revision was not readable",
		);
	}
	await requireDerivedRevisionAccess(context, revision);
	lap?.("readAccessMs");
	return revision;
}

/**
 * Persist a server-side-edited body as the next revision. The edit was applied
 * against `baseRevision`'s content, so the write is always CAS-fenced on it —
 * even when the caller sent no expectedRevision, a concurrent revision write
 * loses the swap instead of silently dropping that write's content.
 */
async function persistEditedOutputRevision(
	context: BaseContext,
	output: OsOutputRow,
	baseRevision: OsOutputRevisionRow,
	content: OsOutputContent,
	note: string | undefined,
	lap?: (stage: string) => void,
): Promise<{ output: OsOutput; revision: OsOutputRevision }> {
	const creator = resolveCreator(context);
	const accessEnvelope = await resolveAccessEnvelope(context);
	lap?.("writeAccessMs");
	const db = queryDb(context);
	const result = await createOsOutputRevision(
		db,
		{
			id: crypto.randomUUID(),
			organizationId: output.organizationId,
			outputId: output.id,
			content: JSON.stringify(content),
			note: note ?? null,
			createdByKind: creator.kind,
			createdById: creator.id,
			...resolveProducer(context),
			accessEnvelope,
			expectedRevision: baseRevision.revision,
		},
		context.env.R2_BUCKET,
		baseRevision,
		lap && { lap, waitUntil: context.waitUntil },
	);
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
			baseRevision.revision,
			latest?.revision ?? null,
		);
	}
	return {
		output: mapOsOutputRow(result.output ?? output),
		revision: mapOsOutputRevisionRow(result.revision),
	};
}

const outputsPatch = authorOs.outputs.patch.handler(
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
		if (input.patch.kind !== output.kind)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`The patch is for a ${input.patch.kind} but the output is a ${output.kind}`,
			);
		return saveOsOutputPatch(queryDb(context), {
			output,
			reloadOutput: () => requireOutput(context, input.outputId),
			currentRevision: (row) => requireCurrentOutputRevision(context, row),
			canReadRevision: (revision) => canReadDerivedRevision(context, revision),
			baseRevision: input.baseRevision,
			patch: input.patch,
			autosave: input.autosave,
			note: input.note,
			expectedWorkspaceId: input.expectedWorkspaceId,
			creator: resolveCreator(context),
			producer: resolveProducer(context),
			accessEnvelope: await resolveAccessEnvelope(context),
		});
	},
);

const outputsChanges = readOs.outputs.changes.handler(
	async ({ input, context }) => {
		const output = await requireOutput(context, input.outputId);
		return osOutputChangesSince(queryDb(context), {
			output,
			current: await requireCurrentOutputRevision(
				context,
				output,
				undefined,
				output.kind !== "sheet",
			),
			sinceRevision: input.sinceRevision,
			canReadRevision: (revision) => canReadDerivedRevision(context, revision),
		});
	},
);

const outputsPatchSlides = authorOs.outputs.patchSlides.handler(
	async ({ input, context }) => {
		requireSavableText(input);
		const output = await requireOutput(context, input.outputId);
		if (output.kind !== "presentation") {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`outputs.patchSlides edits presentations; this output is a ${output.kind}`,
			);
		}
		const base = await requireCurrentOutputRevision(context, output);
		if (
			input.expectedRevision !== undefined &&
			input.expectedRevision !== base.revision
		) {
			throw revisionConflict("Output", input.expectedRevision, base.revision);
		}
		const content = OsOutputContentSchema.parse(JSON.parse(base.content));
		if (content.kind !== "presentation") {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Presentation output carries a non-presentation current revision body",
			);
		}
		let next: Extract<OsOutputContent, { kind: "presentation" }>;
		try {
			next = applyPresentationPatch(content, input.ops);
		} catch (error) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				error instanceof Error ? error.message : "Invalid slide edits",
			);
		}
		return persistEditedOutputRevision(context, output, base, next, input.note);
	},
);

const outputsPatchDocument = authorOs.outputs.patchDocument.handler(
	async ({ input, context }) => {
		requireSavableText(input);
		const output = await requireOutput(context, input.outputId);
		if (output.kind !== "document") {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`outputs.patchDocument edits documents; this output is a ${output.kind}`,
			);
		}
		const base = await requireCurrentOutputRevision(context, output);
		if (
			input.expectedRevision !== undefined &&
			input.expectedRevision !== base.revision
		) {
			throw revisionConflict("Output", input.expectedRevision, base.revision);
		}
		const content = OsOutputContentSchema.parse(JSON.parse(base.content));
		if (content.kind !== "document") {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Document output carries a non-document current revision body",
			);
		}
		let next: Extract<OsOutputContent, { kind: "document" }>;
		try {
			next = applyDocumentBlockPatch(content, input.ops);
		} catch (error) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				error instanceof Error ? error.message : "Invalid document patch",
			);
		}
		return persistEditedOutputRevision(context, output, base, next, input.note);
	},
);

const outputsSetSheetRange = authorOs.outputs.setSheetRange.handler(
	async ({ input, context }) => {
		const start = performance.now();
		let mark = start;
		const durations: Record<string, number> = {};
		const lap = (stage: string) => {
			const now = performance.now();
			durations[stage] = Math.round(now - mark);
			mark = now;
		};
		requireSavableText(input);
		const output = await requireOutput(
			context,
			input.outputId,
			"outputs.write",
		);
		lap("outputLookupMs");
		if (output.kind !== "sheet") {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`outputs.setSheetRange edits sheets; this output is a ${output.kind}`,
			);
		}
		const blockSave = await saveSheetCellPatch(
			queryDb(context),
			{
				output,
				reloadOutput: () =>
					requireOutput(context, input.outputId, "outputs.write"),
				currentRevision: (row) => requireCurrentOutputRevision(context, row),
				canReadRevision: (revision) =>
					canReadDerivedRevision(context, revision),
				baseRevision: input.expectedRevision ?? 0,
				patch: { kind: "sheet", ops: [] },
				note: input.note,
				creator: resolveCreator(context),
				producer: resolveProducer(context),
				accessEnvelope: await resolveAccessEnvelope(context),
			},
			input,
		);
		if (blockSave) {
			lap("saveMs");
			// Range callers retain the full response; editor patch saves return only a receipt.
			const revision = await getOsOutputRevision(queryDb(context), {
				organizationId: output.organizationId,
				workspaceId: output.workspaceId ?? undefined,
				revisionId: blockSave.revision.id,
			});
			if (!revision) throw new Error("Saved sheet revision is missing");
			lap("replyBodyMs");
			console.info({
				event: "os_output_sheet_range_saved",
				...durations,
				handlerMs: Math.round(performance.now() - start),
			});
			return {
				output: blockSave.output,
				revision: mapOsOutputRevisionRow(revision),
			};
		}
		const base = await requireCurrentOutputRevision(context, output, lap);
		if (
			input.expectedRevision !== undefined &&
			input.expectedRevision !== base.revision
		) {
			throw revisionConflict("Output", input.expectedRevision, base.revision);
		}
		const content = OsOutputContentSchema.parse(JSON.parse(base.content));
		if (content.kind !== "sheet") {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Sheet output carries a non-sheet current revision body",
			);
		}
		const columnCount = content.columns.length;
		const width = Math.max(...input.cells.map((row) => row.length));
		if (input.startColumn + width > columnCount) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`The rectangle spans columns ${input.startColumn}..${input.startColumn + width - 1} but the sheet has ${columnCount} columns; columns are added by editors, not by range writes. Declare the column headers first with revise_os_output (content.columns), then write the cells`,
			);
		}
		const endRow = input.startRow + input.cells.length;
		if (endRow > OS_SHEET_MAX_ROWS) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`The rectangle ends at row ${endRow}, beyond the ${OS_SHEET_MAX_ROWS}-row sheet cap`,
			);
		}
		const next = OsOutputContentSchema.safeParse(
			applySheetRange(content, input.startRow, input.startColumn, input.cells),
		);
		if (!next.success) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`The written sheet violates the content schema: ${next.error.issues[0]?.message ?? "invalid"}`,
			);
		}
		lap("editMs");
		const saved = await persistEditedOutputRevision(
			context,
			output,
			base,
			next.data,
			input.note,
			lap,
		);
		console.info({
			event: "os_output_sheet_range_saved",
			...durations,
			handlerMs: Math.round(performance.now() - start),
		});
		return saved;
	},
);

const EXPORT_CONTENT_TYPES = {
	pdf: "application/pdf",
	png: "image/png",
	markdown: "text/markdown; charset=utf-8",
	html: "text/html; charset=utf-8",
	csv: "text/csv; charset=utf-8",
	xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
} as const satisfies Record<OsOutputExportFormat, string>;

/**
 * Print or photograph the output through Browser Rendering. Only `pdf` and
 * `png` come through here: they are renderings of a laid-out page, and that
 * layout is exactly what an Office file must not be made of.
 */
async function renderExportBytes(
	context: BaseContext,
	output: OsOutputRow,
	revision: OsOutputRevision,
	format: "pdf" | "png",
	organization: PresentationAppearance,
	readAsset: OsExportAssetReader,
	revisionHeader: boolean,
): Promise<Uint8Array> {
	if (!context.env.BROWSER) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Output export requires Browser Rendering; the BROWSER binding is not configured",
		);
	}
	const content = await inlineOsExportImages(revision.content, readAsset);
	const html = renderOsOutputHtml(
		mapOsOutputRow(output),
		{
			...revision,
			content,
		},
		organization,
		{ loadBodyFont: true, revisionHeader },
	);
	const response = await runBrowserQuickAction(
		context.env.BROWSER,
		format === "pdf" ? "pdf" : "screenshot",
		{
			html,
			...OS_EXPORT_RESOURCE_WAIT,
			...(format === "png" && content.kind === "presentation"
				? {
						viewport: { width: 1200, height: 675 },
						screenshotOptions: { fullPage: true },
					}
				: {}),
			...(format === "pdf"
				? { pdfOptions: { preferCSSPageSize: true, printBackground: true } }
				: {}),
		},
	);
	const bytes = new Uint8Array(await response.arrayBuffer());
	if (format === "png") {
		const responseType =
			response.headers.get("content-type") ?? EXPORT_CONTENT_TYPES.png;
		if (!isUsableScreenshot(bytes, responseType)) {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				`Browser Rendering returned an unusable image (${responseType}, ${bytes.byteLength} bytes)`,
			);
		}
	} else if (bytes.byteLength === 0) {
		throw createError(
			ErrorCodes.INTERNAL_SERVER_ERROR,
			"Browser Rendering returned an empty PDF",
		);
	}
	return bytes;
}

const outputsExport = authorOs.outputs.export.handler(
	async ({ input, context }) => {
		const output = await requireOutput(context, input.outputId);
		if (
			input.expectedWorkspaceId !== undefined &&
			input.expectedWorkspaceId !== output.workspaceId
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"This file moved to another workspace. Reopen it before exporting.",
			);
		// The kind gate runs before anything else is loaded or rendered: a
		// `.pptx` of a spreadsheet is not a degraded export, it is a category
		// error, and hiding the button in one client is not a refusal.
		const applicableKinds: readonly OsOutputKind[] =
			OS_OUTPUT_EXPORT_FORMAT_KINDS[input.format];
		if (!applicableKinds.includes(output.kind)) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`${input.format} export applies to ${applicableKinds.join(", ")} outputs; this output is a ${output.kind}`,
			);
		}
		const revisionRow = await requireCurrentOutputRevision(context, output);
		const revision = mapOsOutputRevisionRow(revisionRow);
		if (
			input.expectedRevision !== undefined &&
			input.expectedRevision !== revision.revision
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"The saved revision changed. Reload before exporting.",
			);
		let selectedSheetIndex: number | undefined;
		if (input.sheetId) {
			if (input.format !== "csv") {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"sheetId is valid only for CSV exports",
				);
			}
			selectedSheetIndex =
				revision.content.kind === "sheet"
					? revision.content.workbook?.sheets.findIndex(
							(sheet) => sheet.id === input.sheetId,
						)
					: undefined;
			if (selectedSheetIndex === undefined || selectedSheetIndex < 0) {
				throw createError(ErrorCodes.BAD_REQUEST, "Sheet not found");
			}
		}
		const revisionHeader = input.revisionHeader === true;
		if (
			revisionHeader &&
			((output.kind !== "document" && output.kind !== "sheet") ||
				(input.format !== "pdf" &&
					input.format !== "png" &&
					input.format !== "html"))
		) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"revisionHeader is valid only for pdf, png and html exports of documents and sheets",
			);
		}
		let organization: PresentationAppearance = {};
		if (output.kind === "presentation") {
			const [profile, appearance] = await Promise.all([
				getOrganizationProfile(context.db, output.organizationId),
				getOrganizationOsTheme(context.db, output.organizationId),
			]);
			organization = {
				name: profile?.name,
				logoUrl: profile?.logoUrl,
				appearance,
			};
			if (revision.content.kind === "presentation") {
				for (const slide of revision.content.deck?.slides ?? []) {
					for (const element of slide.elements) {
						if (element.type === "logo") {
							element.src ??= organization.logoUrl ?? undefined;
							element.type = element.src ? "image" : "text";
							element.text = organization.name ?? "";
						}
					}
				}
			}
		}
		const readAsset = outputAssetReader({
			organizationId: output.organizationId,
			outputId: output.id,
		});
		let bytes: Uint8Array;
		let extension: string = input.format === "markdown" ? "md" : input.format;
		let contentType: string = EXPORT_CONTENT_TYPES[input.format];
		if (input.format === "pdf" || input.format === "png") {
			bytes = await renderExportBytes(
				context,
				output,
				revision,
				input.format,
				organization,
				readAsset,
				revisionHeader,
			);
		} else if (input.format === "csv" && revision.content.kind === "sheet") {
			const { buildOsSheetCsv } = await import("../../lib/os-output-csv");
			({ bytes, extension, contentType } = await buildOsSheetCsv(
				revision.content,
				input.sheetId,
			));
		} else if (
			(input.format === "markdown" || input.format === "html") &&
			revision.content.kind === "document"
		) {
			const content = await inlineOsExportImages(revision.content, readAsset);
			const { renderOsDocumentMarkdown } =
				await import("@tedix/api-contract/utils/os-output-markdown");
			bytes = new TextEncoder().encode(
				input.format === "markdown"
					? renderOsDocumentMarkdown(content)
					: renderOsOutputHtml(
							mapOsOutputRow(output),
							{ ...revision, content },
							{},
							{ revisionHeader },
						),
			);
		} else if (
			input.format === "html" &&
			revision.content.kind === "presentation"
		) {
			// The same page the PDF is printed from, with every image inlined,
			// so the file opens on its own.
			const content = await inlineOsExportImages(revision.content, readAsset);
			bytes = new TextEncoder().encode(
				renderOsOutputHtml(
					mapOsOutputRow(output),
					{ ...revision, content },
					organization,
				),
			);
		} else if (
			input.format === "xlsx" ||
			input.format === "docx" ||
			input.format === "pptx"
		) {
			// Deferred so the OOXML writers stay off the router's import graph
			// until an Office export is actually asked for.
			const { buildOsOutputOfficeExport } =
				await import("../../lib/os-output-office");
			const { prepareOsPptxImages, rasterizeOsPptxImage } =
				await import("../../lib/os-pptx-images");
			bytes = await buildOsOutputOfficeExport(
				input.format,
				input.format === "pptx"
					? await prepareOsPptxImages(
							revision.content,
							context.env.BROWSER,
							readAsset,
						)
					: await inlineOsOutputAssets(revision.content, readAsset),
				output.title,
				organization,
				input.format === "pptx" && context.env.BROWSER
					? (source, width, height) =>
							rasterizeOsPptxImage(context.env.BROWSER, source, width, height)
					: undefined,
			);
		} else {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Export format does not match stored content",
			);
		}
		const tabSuffix =
			selectedSheetIndex !== undefined ? `-tab-${selectedSheetIndex + 1}` : "";
		// A copy with the header is a different file from the plain export of
		// the same revision, so neither replaces the other.
		const headerSuffix = revisionHeader ? "-header" : "";
		const file = `rev-${revision.revision}${tabSuffix}${headerSuffix}.${extension}`;
		const key = `os-exports/${output.organizationId}/${output.id}/${file}`;
		await context.env.R2_BUCKET.put(key, bytes, {
			httpMetadata: { contentType },
			customMetadata: {
				organizationId: output.organizationId,
				outputId: output.id,
				revision: String(revision.revision),
				exportedAt: new Date().toISOString(),
			},
		});
		return {
			key,
			format: input.format,
			revision: revision.revision,
			sizeBytes: bytes.byteLength,
			// Built on the configured public origin, never the request URL: a
			// service-binding or OS-proxy call arrives as `https://api/...`,
			// which no browser can open.
			url: new URL(
				`/os-exports/${output.id}/${file}`,
				context.env.API_URL,
			).toString(),
		};
	},
);

const DISPLAY_IMAGE_MAX_BYTES = 5 * 1024 * 1024;

/** Whether the content itself links to this image. A deck's logo element is checked separately. */
function contentLinksImage(content: OsOutputContent, url: string): boolean {
	if (content.kind === "presentation")
		return (
			content.deck?.logo?.src === url ||
			(content.deck?.slides ?? []).some(
				(slide) =>
					slide.backgroundImage === url ||
					slide.elements.some(
						(element) =>
							(element.type === "image" ||
								element.type === "svg" ||
								element.type === "logo") &&
							element.src === url,
					),
			)
		);
	if (content.kind !== "document") return false;
	const linked = (node: OsRichTextNode): boolean =>
		(node.type === "image" && node.attrs?.src === url) ||
		(node.content ?? []).some(linked);
	return (content.richText?.content ?? []).some(linked);
}

/** The output an image call names, once the caller may read its current revision. */
async function requireImageOutput(
	context: BaseContext,
	input: { outputId: string; workspaceId?: string },
): Promise<OsOutputRow> {
	const output = await requireOutput(context, input.outputId);
	if (
		input.workspaceId !== undefined &&
		output.workspaceId !== input.workspaceId
	)
		throw createError(ErrorCodes.NOT_FOUND, "OS output not found");
	const [current] = await listOsOutputRevisions(
		queryDb(context),
		{ organizationId: output.organizationId, outputId: output.id },
		{ limit: 1 },
	);
	if (!current)
		throw createError(
			ErrorCodes.INTERNAL_SERVER_ERROR,
			"OS output current revision was not readable",
		);
	await requireDerivedRevisionAccess(context, current);
	return output;
}

/**
 * One image of an output, embedded for an editor that has no network or an
 * agent that wants to see it. A stored image is served when the caller may
 * read the output and the output holds it. A linked image is fetched only
 * when the saved file uses the link, so this reaches nothing an export of
 * the same file does not.
 */
const outputsImage = readOs.outputs.image.handler(
	async ({ input, context }) => {
		if (outputAssetDigest(input.url)) {
			const output = await requireImageOutput(context, input);
			const dataUrl = await readOutputAsset(
				{ organizationId: output.organizationId, outputId: output.id },
				input.url,
			);
			if (!dataUrl)
				throw createError(
					ErrorCodes.NOT_FOUND,
					"This file holds no such image",
				);
			return { dataUrl };
		}
		const output = await requireOutput(context, input.outputId);
		if (
			input.workspaceId !== undefined &&
			output.workspaceId !== input.workspaceId
		)
			throw createError(ErrorCodes.NOT_FOUND, "OS output not found");
		const { content } = mapOsOutputRevisionRow(
			await requireCurrentOutputRevision(context, output),
		);
		let linked = contentLinksImage(content, input.url);
		if (
			!linked &&
			content.kind === "presentation" &&
			content.deck?.slides.some((slide) =>
				slide.elements.some((element) => element.type === "logo"),
			)
		) {
			const profile = await getOrganizationProfile(
				context.db,
				output.organizationId,
			);
			linked = profile?.logoUrl === input.url;
		}
		if (!linked)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"This link is not an image of the saved file",
			);
		try {
			return {
				dataUrl: await fetchOsExportImage(input.url, DISPLAY_IMAGE_MAX_BYTES),
			};
		} catch {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"The image could not be loaded. It must be a public HTTPS image of at most 5 MB.",
			);
		}
	},
);

/** Store one image with a file so its content can name it by reference. */
const outputsUploadImage = authorOs.outputs.uploadImage.handler(
	async ({ input, context }) => {
		const output = await requireImageOutput(context, input);
		if (output.kind !== "presentation" && output.kind !== "document")
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Images are stored with presentations and documents; this output is a ${output.kind}`,
			);
		return {
			reference: await storeOutputAsset(
				{ organizationId: output.organizationId, outputId: output.id },
				input.dataUrl,
			),
		};
	},
);

const outputsPin = authorOs.outputs.pin.handler(async ({ input, context }) => {
	const output = await requireOutput(context, input.outputId);
	const row = await updateOsOutput(
		queryDb(context),
		{
			organizationId: output.organizationId,
			workspaceId: context.workspaceFileSourceId,
			outputId: output.id,
		},
		{ pinnedAt: input.pinned ? new Date().toISOString() : null },
	);
	if (!row) throw createError(ErrorCodes.NOT_FOUND, "OS output not found");
	return { output: mapOsOutputRow(row) };
});

const outputsSetFolder = authorOs.outputs.setFolder.handler(
	async ({ input, context }) => {
		const output = await requireOutput(context, input.outputId);
		const row = await updateOsOutput(
			queryDb(context),
			{
				organizationId: output.organizationId,
				workspaceId: context.workspaceFileSourceId,
				outputId: output.id,
			},
			{ folderPath: input.folderPath },
		);
		if (!row) throw createError(ErrorCodes.NOT_FOUND, "OS output not found");
		return { output: mapOsOutputRow(row) };
	},
);

const outputsListFolders = readOs.outputs.listFolders.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		return {
			items: await listOsOutputFolders(queryDb(context), {
				organizationId: workspace.organizationId,
				workspaceId: workspace.id,
			}),
		};
	},
);

const outputsRenameFolder = authorOs.outputs.renameFolder.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		return {
			moved: await renameOsOutputFolder(
				queryDb(context),
				{
					organizationId: workspace.organizationId,
					workspaceId: workspace.id,
				},
				input.from,
				input.to,
			),
		};
	},
);

const outputsDeleteFolder = authorOs.outputs.deleteFolder.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		return {
			moved: await deleteOsOutputFolder(
				queryDb(context),
				{
					organizationId: workspace.organizationId,
					workspaceId: workspace.id,
				},
				input.path,
			),
		};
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
