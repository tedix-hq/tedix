import { implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import { OS_SHEET_MAX_ROWS } from "@tedix/api-contract/utils/os-output-limits";
import { yearlyBudgetSheet } from "@tedix/api-contract/utils/yearly-budget-sheet";
import type { SheetYearCopyPlan } from "@tedix/api-contract/schemas/os-sheet-year-copy";
import { cellPlaceAt } from "@tedix/api-contract/utils/cell-place";
import { requireSavableText } from "../../lib/savable-text";
import {
	keepSuggestions,
	normalizeOsOutputInput,
} from "@tedix/api-contract/utils/os-output-input";
import {
	documentFields,
	fillDocumentFields,
	unknownDocumentFields,
	savedDocument,
	withDocumentLook,
} from "@tedix/api-contract/utils/os-document-template";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import { translatedDocument } from "@tedix/api-contract/utils/document-translation";
import type { DocumentTranslationInput } from "@tedix/api-contract/schemas/os-document-translation";
import { editableStoredContent } from "../../services/os-output-patch";
import type {
	ImportedExcelComment,
	ImportedWordComment,
	OsOutputCommentAnchor,
} from "@tedix/api-contract/schemas/os-output-comments";
import {
	passageAt,
	passageTextOf,
} from "@tedix/api-contract/utils/text-passage";
import {
	type OsOutputContent,
	type OsOutputContentInput,
	type OsOutputKind,
	OsOutputContentSchema,
} from "@tedix/api-contract/schemas/os-output-content";
import {
	getOsOutput,
	getOsOutputInWorkspace,
	readOutputRevisionRow,
	listOsOutputRevisions,
} from "../../services/workspace-output-storage-reads";
import {
	saveNewOutput,
	saveOutputRevision,
} from "../../services/workspace-output-revisions";
import { parseOutputContentWithImages } from "../../services/os-output-assets";
import { dropSlideSheetLink } from "@tedix/api-contract/utils/slide-sheet-values";
import { mergeOsOutputAccessEnvelopes } from "@tedix/db/utils/os-output-access-envelope";
import type { NewOutputCommentRow } from "@tedix/db/queries/output-comments";
import {
	mapOsOutputRevisionRow,
	mapOsOutputRow,
} from "../../services/os-output-library";
import { attachOutputEditor } from "../../services/os-output-editor";
import { requireOrgId } from "../org-scope";
import { AUTHZ, withAuthorization } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";
import {
	queryDb,
	resolveCreator,
	resolveProducer,
} from "./workspace-request-context";
import { keyedRowId } from "../keyed-create";
import { seededUuid } from "./work-items/proposal-start-helpers";
import {
	requireOutput,
	requireSharedOutput,
	requireWorkspace,
} from "./workspace-guards";
import { readSavedLook } from "./os-document-look";
import { revisionConflict } from "./workspace-errors";
import {
	canReadDerivedRevision,
	resolveAccessEnvelope,
} from "./os-output-access";
import {
	mergeStaleSave,
	requireCurrentOutputRevision,
} from "./os-output-edits";

const LOOK_NEEDS_DOCUMENT =
	"Looks, templates and fields belong to documents; this file is of another kind";

const os = implement(osWorkspacesContract).$context<BaseContext>();
const authed = os.use(withAuth).use(osAudit(OS_WORKSPACES_AUDIT));
const readOs = authed.use(AUTHZ.osRead);
const authorOs = authed.use(AUTHZ.osAuthor);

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

function initialOfficeComments(
	content: OsOutputContent,
	word: ImportedWordComment[] | undefined,
	excel: ImportedExcelComment[] | undefined,
	scope: { organizationId: string; outputId: string; createdAt: string },
): NewOutputCommentRow[] | undefined {
	if (!word?.length && !excel?.length) return;
	if (word?.length && content.kind !== "document")
		throw createError(ErrorCodes.BAD_REQUEST, "Word comments need a document.");
	if (excel?.length && content.kind !== "sheet")
		throw createError(ErrorCodes.BAD_REQUEST, "Excel comments need a sheet.");
	const text =
		content.kind === "document" ? passageTextOf(content.richText) : "";
	return [...(word ?? []), ...(excel ?? [])].flatMap((review) => {
		let anchor: OsOutputCommentAnchor;
		const authorType = "sheetId" in review ? "imported_excel" : "imported_word";
		if ("sheetId" in review) {
			const sheet =
				content.kind === "sheet" &&
				content.workbook.sheets.find(({ id }) => id === review.sheetId);
			const { row, column } = review;
			if (!sheet || row >= OS_SHEET_MAX_ROWS || !sheet.columns[column])
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"An Excel comment is outside the copied cells.",
				);
			anchor = {
				kind: "cells",
				cells: cellPlaceAt(
					sheet,
					{ from: row, to: row },
					{ from: column, to: column },
				),
			};
		} else {
			const end = review.start + review.text.length;
			if (!text.startsWith(review.text, review.start))
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"A Word comment does not match the text at its imported position.",
				);
			anchor = { kind: "text", passage: passageAt(text, review.start, end) };
		}
		const id = crypto.randomUUID();
		const rows: NewOutputCommentRow[] = [
			{
				...scope,
				id,
				threadId: id,
				authorType,
				authorId: review.authorName,
				body: review.body,
				createdAt: review.createdAt ?? scope.createdAt,
				anchor,
				anchorRevision: 1,
			},
		];
		for (const reply of review.replies ?? [])
			rows.push({
				...scope,
				id: crypto.randomUUID(),
				threadId: id,
				authorType,
				authorId: reply.authorName,
				body: reply.body,
				createdAt: reply.createdAt ?? scope.createdAt,
				anchor: null,
				anchorRevision: 1,
			});
		return rows;
	});
}

const readAgendaWork = withAuthorization("tedis:read", "mcp:work.read");
export const outputsCreate = authorOs.outputs.create
	.use((options, input, done) =>
		input.agendaFromDocumentId
			? readAgendaWork(options, input, done)
			: options.next(),
	)
	.handler(async ({ input, context }) => {
		if (!input.agendaFromDocumentId)
			return createWorkspaceOutput(context, input);
		if (
			input.kind !== "document" ||
			!input.workspaceId ||
			input.content !== undefined
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"A next agenda needs a document in the same workspace and no supplied content.",
			);
		const { draftMeetingAgenda } = await import("./os-meeting-agenda");
		const draft = await draftMeetingAgenda(context, {
			workspaceId: input.workspaceId,
			outputId: input.agendaFromDocumentId,
		});
		return createWorkspaceOutput(
			context,
			{ ...input, content: draft.content },
			{ folderPath: draft.folderPath, accessEnvelope: draft.accessEnvelope },
		);
	});

type CreateOutputInput = Parameters<
	Parameters<typeof authorOs.outputs.create.handler>[0]
>[0]["input"];

export async function createWorkspaceOutput(
	context: BaseContext,
	input: CreateOutputInput,
	source?: {
		outputId?: string;
		folderPath: string | null;
		accessEnvelope: string | null;
	},
) {
	requireSavableText(input);
	let mark = performance.now();
	const lap = (name: string) => {
		const now = performance.now();
		context.serverTiming?.push(`output-${name};dur=${(now - mark).toFixed(1)}`);
		mark = now;
	};
	const organizationId = requireOrgId(context);
	if (
		input.sheetTemplate &&
		(input.kind !== "sheet" || input.content !== undefined)
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Choose a sheet template with kind sheet and omit content.",
		);
	let content = normalizeOutputBody(
		input.sheetTemplate
			? yearlyBudgetSheet()
			: (input.content ?? emptyOutputContent(input.kind)),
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
	// A keyed create names its file, so a repeated send finds the first one.
	const keyedId =
		source?.outputId ??
		(input.idempotencyKey
			? await keyedRowId(
					context,
					"os-output",
					organizationId,
					input.idempotencyKey,
				)
			: undefined);
	const saved = await savedForKey(
		context,
		organizationId,
		input.workspaceId,
		keyedId,
	);
	if (saved) {
		await attachSavedEditor(context, workspace, saved);
		return createResult(saved);
	}
	const creator = resolveCreator(context);
	let accessEnvelope = await resolveAccessEnvelope(context);
	if (source)
		accessEnvelope = mergeOsOutputAccessEnvelopes(
			accessEnvelope,
			source.accessEnvelope,
		);
	lap("envelope");
	if (input.lookOutputId) {
		if (content.kind !== "document")
			throw createError(ErrorCodes.BAD_REQUEST, LOOK_NEEDS_DOCUMENT);
		const saved = await readSavedLook(
			context,
			input.lookOutputId,
			input.workspaceId,
		);
		content = withDocumentLook(content, saved.look);
		accessEnvelope = mergeOsOutputAccessEnvelopes(
			accessEnvelope,
			saved.accessEnvelope,
		);
	}
	const now = new Date().toISOString();
	const outputId = keyedId ?? crypto.randomUUID();
	const revisionId = crypto.randomUUID();
	let comments = initialOfficeComments(
		content,
		input.importedWordComments,
		input.importedExcelComments,
		{
			organizationId,
			outputId,
			createdAt: now,
		},
	);
	if (keyedId && comments) comments = await keyedComments(keyedId, comments);
	const accountability = {
		organizationId,
		createdByKind: creator.kind,
		createdById: creator.id,
		createdAt: now,
	};
	const created = await saveNewOutput(
		queryDb(context),
		{
			...accountability,
			id: outputId,
			workspaceId: input.workspaceId,
			kind: input.kind,
			title: input.title,
			folderPath: source?.folderPath,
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
		undefined,
		comments,
	).catch(async (error: unknown) => {
		// The same key arriving twice at once: the second insert loses.
		const first = await savedForKey(
			context,
			organizationId,
			input.workspaceId!,
			keyedId,
		);
		if (first) return { ...first, repeated: true as const };
		throw error;
	});
	if ("repeated" in created) return createResult(created);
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
}

/** The file an earlier send of this keyed create saved, if there is one. */
async function savedForKey(
	context: BaseContext,
	organizationId: string,
	workspaceId: string | null,
	outputId: string | undefined,
) {
	if (!outputId) return null;
	const db = queryDb(context);
	// The workspace itself answers first: the directory can lag a new file.
	const here =
		workspaceId &&
		(await getOsOutputInWorkspace(
			db,
			{ organizationId, workspaceId },
			outputId,
		));
	// A file moved since then is found through the directory.
	const found = here || (await getOsOutput(db, { organizationId, outputId }));
	if (!found) return null;
	const output = await requireOutput(
		context,
		found.id,
		undefined,
		found.workspaceId ?? undefined,
	);
	const revision = await requireCurrentOutputRevision(context, output);
	return { output, revision };
}

type SavedFile = NonNullable<Awaited<ReturnType<typeof savedForKey>>>;

function createResult({ output, revision }: SavedFile) {
	return {
		output: mapOsOutputRow(output),
		revision: mapOsOutputRevisionRow(revision),
	};
}

/** Attaches the editor to a saved file, also one an earlier send left without. */
function attachSavedEditor(
	context: BaseContext,
	workspace: Awaited<ReturnType<typeof requireWorkspace>> | undefined,
	{ output, revision }: SavedFile,
) {
	return attachOutputEditor(
		context,
		output,
		workspace && { workspace, output, revision },
	);
}

/** Imported comments keep their ids across sends, so none is added twice. */
async function keyedComments(outputId: string, rows: NewOutputCommentRow[]) {
	const ids = new Map<string, string>();
	for (const [index, row] of rows.entries())
		ids.set(row.id, await seededUuid(JSON.stringify([outputId, index])));
	return rows.map((row) => ({
		...row,
		id: ids.get(row.id)!,
		threadId: ids.get(row.threadId)!,
	}));
}

/** The title a copy gets when the caller names none, kept within the title limit. */
function copyTitle(title: string): string {
	const suffix = " copy";
	return `${title.slice(0, 120 - suffix.length).trimEnd()}${suffix}`;
}

interface CopyInput {
	fields?: Record<string, string>;
	lookOutputId?: string;
	savedAs?: "look" | "template";
}

function requireTranslationSource(
	source: Awaited<ReturnType<typeof requireOutput>>,
	translation: DocumentTranslationInput,
	options: CopyInput,
) {
	if (
		source.kind !== "document" ||
		source.savedAs ||
		options.fields ||
		options.lookOutputId ||
		options.savedAs
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Translate a document, without template or look options.",
		);
	if (translation.workspaceId !== source.workspaceId)
		throw createError(
			ErrorCodes.CONFLICT,
			"The document moved. Reopen it before translating.",
		);
}

function translationOf(
	revisionId: string,
	content: unknown,
	translation: DocumentTranslationInput,
) {
	if (revisionId !== translation.sourceRevisionId)
		throw createError(
			ErrorCodes.CONFLICT,
			"The German document changed. Reopen the translation to review the latest version.",
		);
	const body = OsOutputContentSchema.parse(content);
	const translated =
		body.kind === "document" &&
		!body.file &&
		translatedDocument(body, translation);
	const checked = OsOutputContentSchema.safeParse(translated);
	if (!checked.success)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Review every section and keep the protected names, dates and amounts unchanged.",
		);
	return checked.data;
}

/** The document a copy becomes, or nothing when it is a plain copy. */
async function copiedDocument(
	context: BaseContext,
	source: Awaited<ReturnType<typeof requireOutput>>,
	content: unknown,
	input: CopyInput,
) {
	const { fields, lookOutputId } = input;
	// Values make a document of a template; a plain copy stays a template.
	const savedAs = input.savedAs ?? (fields ? null : source.savedAs);
	if (!source.savedAs && !fields && !lookOutputId && !savedAs) return undefined;
	let document = OsOutputContentSchema.parse(content);
	if (document.kind !== "document")
		throw createError(ErrorCodes.BAD_REQUEST, LOOK_NEEDS_DOCUMENT);
	const unknown = fields && unknownDocumentFields(document, fields);
	if (unknown?.length) {
		const names = documentFields(document).map(({ name }) => name);
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`“${source.title}” has no field named ${unknown.join(", ")}. ${names.length ? `Its fields are: ${names.join(", ")}` : "It has no fields to fill in"}. Nothing was made.`,
		);
	}
	const saved = lookOutputId
		? await readSavedLook(context, lookOutputId, source.workspaceId)
		: undefined;
	if (saved) document = withDocumentLook(document, saved.look);
	if (fields) document = fillDocumentFields(document, fields);
	if (savedAs === "look" && !document.appearance?.look)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"This document has no look of its own to save yet",
		);
	return {
		document: savedAs ? savedDocument(document, savedAs) : document,
		savedAs,
		lookAccess: saved?.accessEnvelope,
		openFields: savedAs ? [] : documentFields(document).map(({ name }) => name),
	};
}

/** Checks a copy before it is made and names the fields it leaves empty. */
export async function openFieldsOfCopy(
	context: BaseContext,
	outputId: string,
	input: CopyInput & { translation?: DocumentTranslationInput },
): Promise<string[]> {
	const source = await requireOutput(context, outputId);
	const current = await requireCurrentOutputRevision(context, source);
	const content: unknown = JSON.parse(current.content);
	if (input.translation) {
		requireTranslationSource(source, input.translation, input);
		translationOf(current.id, content, input.translation);
		return [];
	}
	const copy = await copiedDocument(context, source, content, input);
	return copy?.openFields ?? [];
}

async function sheetYearCopy(
	content: OsOutputContent,
	plan: SheetYearCopyPlan,
	revisionId: string,
) {
	if (content.kind !== "sheet")
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Choose a Sheet to copy into a new year.",
		);
	const { prepareSheetYearCopy } =
		await import("@tedix/api-contract/utils/sheet-year-copy");
	const result = prepareSheetYearCopy(content.workbook, plan, revisionId);
	if ("error" in result)
		throw createError(ErrorCodes.BAD_REQUEST, result.error);
	return result;
}

export const outputsPreviewSheetYearCopy =
	readOs.outputs.previewSheetYearCopy.handler(async ({ input, context }) => {
		const source = await requireOutput(context, input.outputId);
		if (source.kind !== "sheet" || source.status !== "active")
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Choose an active Sheet to copy into a new year.",
			);
		const current = await requireCurrentOutputRevision(context, source);
		const content = canonicalizeOutputContent(
			OsOutputContentSchema.parse(JSON.parse(current.content)),
		);
		return (await sheetYearCopy(content, input.plan, current.id)).preview;
	});

export const outputsDuplicate = authorOs.outputs.duplicate.handler(
	async ({ input, context }) => {
		requireSavableText(input);
		const source = await requireOutput(context, input.outputId);
		const workspace = source.workspaceId
			? await requireWorkspace(context, source.workspaceId)
			: undefined;
		const current = await requireCurrentOutputRevision(context, source);
		const { translation, yearCopy } = input;
		const keyedId = input.idempotencyKey
			? await keyedRowId(
					context,
					"os-output",
					source.organizationId,
					input.idempotencyKey,
				)
			: undefined;
		const repeated = () =>
			savedForKey(context, source.organizationId, source.workspaceId, keyedId);
		if (translation || yearCopy) {
			if (translation) requireTranslationSource(source, translation, input);
			if (
				yearCopy &&
				(source.kind !== "sheet" ||
					source.status !== "active" ||
					translation ||
					input.fields ||
					input.savedAs ||
					input.lookOutputId)
			)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Choose an active Sheet to copy into a new year.",
				);
			const saved = await repeated();
			if (saved) {
				await attachSavedEditor(context, workspace, saved);
				return { ...createResult(saved), openFields: [] };
			}
			if (yearCopy && current.id !== yearCopy.revisionId)
				throw createError(
					ErrorCodes.CONFLICT,
					"The source Sheet changed. Preview the copy again before saving.",
				);
		}
		// A copy is new bytes of the same sources: it needs what the revision
		// it was made from needs, plus whatever its author adds.
		let accessEnvelope = mergeOsOutputAccessEnvelopes(
			current.accessEnvelope,
			await resolveAccessEnvelope(context),
		);
		// Stored images belong to one file. Embedding them here lets the copy
		// store its own, so neither file depends on the other.
		let content = await parseOutputContentWithImages(current);
		if (translation) content = translationOf(current.id, content, translation);
		if (yearCopy)
			content = (
				await sheetYearCopy(
					canonicalizeOutputContent(OsOutputContentSchema.parse(content)),
					yearCopy.plan,
					current.id,
				)
			).content;
		if (
			source.kind === "presentation" &&
			current.content.includes('"sheetLinkProof"')
		) {
			const parsed = OsOutputContentSchema.parse(content);
			if (parsed.kind === "presentation")
				for (const slide of parsed.deck.slides)
					slide.elements.forEach(dropSlideSheetLink);
			content = parsed;
		}
		const copy = await copiedDocument(context, source, content, input);
		const savedAs = copy?.savedAs ?? null;
		if (copy) content = canonicalizeOutputContent(copy.document);
		if (copy?.lookAccess)
			accessEnvelope = mergeOsOutputAccessEnvelopes(
				accessEnvelope,
				copy.lookAccess,
			);
		const openFields = copy?.openFields ?? [];
		const saved = translation ? undefined : await repeated();
		if (saved) {
			await attachSavedEditor(context, workspace, saved);
			return { ...createResult(saved), openFields };
		}
		const creator = resolveCreator(context);
		const now = new Date().toISOString();
		const outputId = keyedId ?? crypto.randomUUID();
		const revisionId = crypto.randomUUID();
		const accountability = {
			organizationId: source.organizationId,
			createdByKind: creator.kind,
			createdById: creator.id,
			createdAt: now,
		};
		const created = await saveNewOutput(
			queryDb(context),
			{
				...accountability,
				id: outputId,
				workspaceId: source.workspaceId,
				kind: source.kind,
				title:
					input.title ??
					(yearCopy
						? `${source.title.slice(0, 113).trimEnd()} ${yearCopy.plan.toYear}`
						: translation
							? `${source.title.slice(0, 110).trimEnd()} (English)`
							: copyTitle(source.title)),
				status: "active",
				savedAs,
				currentRevisionId: revisionId,
				updatedAt: now,
			},
			{
				...accountability,
				id: revisionId,
				outputId,
				revision: 1,
				content: JSON.stringify(content),
				note: yearCopy
					? `New-year copy of “${source.title}” (revision ${current.revision})`
					: translation
						? `English translation of “${source.title}” (revision ${current.revision})`
						: `Copy of “${source.title}”`,
				...resolveProducer(context),
				accessEnvelope,
			},
		).catch(async (error: unknown) => {
			const first = await repeated();
			if (first) return { ...first, repeated: true as const };
			throw error;
		});
		if (!("repeated" in created))
			await attachSavedEditor(context, workspace, created);
		return { ...createResult(created), openFields };
	},
);

export const outputsRevise = authorOs.outputs.revise.handler(
	async ({ input, context }) => {
		requireSavableText(input);
		const output = await requireSharedOutput(context, input.outputId, "edit");
		if (
			input.expectedWorkspaceId !== undefined &&
			input.expectedWorkspaceId !== output.workspaceId
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"This file moved to another workspace. Reopen it before saving.",
			);
		const base = await requireCurrentOutputRevision(context, output);
		const db = queryDb(context);
		if (input.expectedRevisionId && input.expectedRevisionId !== base.id) {
			const expected = await readOutputRevisionRow(db, {
				organizationId: output.organizationId,
				workspaceId: output.workspaceId ?? undefined,
				revisionId: input.expectedRevisionId,
			});
			const expectedRevision =
				expected?.outputId === output.id &&
				(await canReadDerivedRevision(context, expected))
					? expected.revision
					: null;
			throw revisionConflict("Output", expectedRevision, base.revision);
		}
		let content = normalizeOutputBody(input.content);
		if (content.kind !== output.kind) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Content body is ${content.kind} but the output is ${output.kind}`,
			);
		}
		const creator = resolveCreator(context);
		let accessEnvelope = await resolveAccessEnvelope(context);
		if (input.reviewedRevisionId) {
			if (
				context.authType !== "user" ||
				creator.kind !== "user" ||
				context.workspaceAgentTurnId
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Only a person can save comparison decisions.",
				);
			if (
				content.kind !== "document" ||
				!input.expectedRevisionId ||
				!input.note?.trim()
			)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Pin both document versions and include the decision note.",
				);
			const reviewed = await readOutputRevisionRow(db, {
				organizationId: output.organizationId,
				workspaceId: output.workspaceId ?? undefined,
				revisionId: input.reviewedRevisionId,
			});
			if (
				reviewed?.outputId !== output.id ||
				reviewed.revision >= base.revision ||
				!(await canReadDerivedRevision(context, reviewed))
			)
				throw createError(
					ErrorCodes.NOT_FOUND,
					"The earlier document version is unavailable.",
				);
			accessEnvelope = mergeOsOutputAccessEnvelopes(
				accessEnvelope,
				reviewed.accessEnvelope,
			);
		}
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
		if (content.kind === "document")
			content = keepSuggestions(content, editableStoredContent(base));
		const revisionId = crypto.randomUUID();
		const result = await saveOutputRevision(db, {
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
			reviewedRevisionId: input.reviewedRevisionId,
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
				expectedRevision ?? base.revision,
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
