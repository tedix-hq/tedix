/** Local fixture handlers: Output and collaboration-proposal procedures. */

import { yearlyBudgetSheet } from "@tedix/api-contract/utils/yearly-budget-sheet";
import type { SheetYearCopyPlan } from "@tedix/api-contract/schemas/os-sheet-year-copy";
import type { prepareSheetYearCopy } from "@tedix/api-contract/utils/sheet-year-copy";
import { documentTranslationInput } from "@tedix/api-contract/schemas/os-document-translation";
import { translatedDocument } from "@tedix/api-contract/utils/document-translation";
import { mergeOutputContent } from "@tedix/api-contract/utils/output-merge";
import {
	hasWords,
	searchPhraseMatcher,
	searchWords,
} from "@tedix/api-contract/utils/search-words";
import type { SearchCreation } from "@tedix/api-contract/schemas/search-creation";
import { TEDIS } from "./tedis";
import memberData from "../demo-pack/members.json";
import { localSharePeople } from "./sharing";
import { SAMPLE_FILE_CREATOR } from "./search-sample";
import { nameOutputRevisionInput } from "@tedix/api-contract/schemas/os-output-version-name";
import type {
	ArchivedFolderInputSchema,
	OutputRestoreSelectionSchema,
} from "@tedix/api-contract/schemas/os-output-bulk";
import type { z } from "zod";
import type {
	SheetHistoryCell,
	SheetRangeRecovery,
} from "@tedix/api-contract/schemas/os-output-workbook";
import type { PivotCountRead } from "@tedix/api-contract/schemas/os-output-pivot-count";
import {
	readOsWorkbookPivotCount,
	workbookRangeText,
} from "@tedix/api-contract/utils/os-workbook-pivot";
import {
	planSheetRangeRecovery,
	SheetRecoveryError,
} from "@tedix/api-contract/utils/sheet-recovery";
import { sheetCellHistoryValue } from "@tedix/api-contract/utils/sheet-changes";
import { formatWorkbookNumber } from "@tedix/api-contract/utils/workbook-number-format";
import {
	blocksFromRichText,
	documentBlockText,
} from "@tedix/api-contract/utils/os-document";
import {
	canonicalizeOutputContent,
	type OsOutputContentDraft,
} from "@tedix/api-contract/utils/os-output-content";
import {
	applyOutputPatch,
	diffOutputContent,
	type OutputPatch,
} from "@tedix/api-contract/utils/output-patch";
import {
	documentFields,
	fillDocumentFields,
	savedDocument,
	withDocumentLook,
} from "@tedix/api-contract/utils/os-document-template";
import {
	applySheetRange,
	SheetSourceEditError,
} from "@tedix/api-contract/utils/sheet-range";
import type { SheetCellSource } from "@tedix/api-contract/schemas/os-sheet-source";
import type { OsSlideSheetSource } from "@tedix/api-contract/schemas/os-output-presentation";
import {
	dropSlideSheetLink,
	slideSheetValues,
} from "@tedix/api-contract/utils/slide-sheet-values";
import type { AppRuntimeFiles } from "@tedix/api-contract/schemas/os-app-runtime";
import type { OsCollaborationProposal } from "@tedix/api-contract/schemas/os-collaboration";
import type { OsGadgetRevision } from "@tedix/api-contract/schemas/os-gadgets";
import type {
	OsOutput,
	OsOutputContent,
	OsOutputRevision,
} from "@tedix/api-contract/schemas/os-output-content";
import type { OsOutputLibraryItem } from "@tedix/api-contract/schemas/os-workspaces";
import {
	editableLocalContent,
	LOCAL_OUTPUT_PROJECTIONS,
	nextId,
	now,
	ORG_ID,
	revisionConflict,
	RpcError,
} from "./core";
import {
	findCollaborationProposal,
	findGadget,
	findOutput,
	findWorkspace,
	latestRevision,
	localOutputLibraryItem,
} from "./lookups";
import { localOutputAssets, noteLocalFileSave, state } from "./state";
import { downloadLocalOutputZip, exportLocalOutput } from "./output-downloads";

/** A document in a saved look, with its logo embedded. */
function inLook(content: OsOutputContent, lookOutputId?: string) {
	const saved =
		lookOutputId &&
		latestRevision(
			state.outputRevisions.filter((row) => row.outputId === lookOutputId),
		)?.content;
	if (content.kind !== "document" || !saved || saved.kind !== "document")
		return content;
	const look = structuredClone(saved.appearance?.look);
	if (look?.logo)
		look.logo.src =
			localOutputAssets.get(`${lookOutputId}:${look.logo.src}`) ??
			look.logo.src;
	return withDocumentLook(content, look);
}

function activeFolderFiles(workspaceId: string, path: string) {
	return state.outputs.filter(
		(output) =>
			output.workspaceId === workspaceId &&
			output.status === "active" &&
			(output.folderPath === path || output.folderPath?.startsWith(`${path}/`)),
	);
}

function archiveFile(output: OsOutput) {
	output.status = "archived";
	output.updatedAt = now();
	return { output };
}

let loadYearCopy: () => Promise<typeof prepareSheetYearCopy>;

export function configureLocalSheetYearCopy(load: typeof loadYearCopy) {
	loadYearCopy = load;
}

export const outputHandlers = {
	"osWorkspaces/outputs/listFolders": (input: {
		workspaceId: string;
		path?: string;
		activeOnly?: boolean;
	}) => {
		findWorkspace(input.workspaceId);
		if (input.path)
			return {
				items: [],
				fileCount: activeFolderFiles(input.workspaceId, input.path).length,
			};
		const paths = state.outputs.flatMap((output) =>
			output.workspaceId === input.workspaceId &&
			output.folderPath &&
			(!input.activeOnly || output.status === "active")
				? [output.folderPath]
				: [],
		);
		const folders = new Set<string>();
		for (let path of paths) {
			while (path && !folders.has(path)) {
				folders.add(path);
				path = path.slice(0, Math.max(0, path.lastIndexOf("/")));
			}
		}
		return { items: [...folders].sort() };
	},
	"osWorkspaces/outputs/list": (
		input:
			| {
					workspaceId?: string;
					kind?: OsOutput["kind"];
					status?: OsOutput["status"];
					savedAs?: OsOutput["savedAs"];
					limit?: number;
					offset?: number;
			  }
			| undefined,
	) => {
		const offset = input?.offset ?? 0;
		const end = offset + (input?.limit ?? 50);
		const rows = state.outputs
			.filter(
				(row) =>
					(input?.workspaceId === undefined ||
						row.workspaceId === input.workspaceId) &&
					(input?.kind === undefined || row.kind === input.kind) &&
					(!input?.savedAs || row.savedAs === input.savedAs) &&
					(input?.status === undefined || row.status === input.status),
			)
			.sort(
				(a, b) =>
					b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id),
			);
		const truncated = end < rows.length;
		return {
			items: rows.slice(offset, end),
			truncated,
			nextOffset: truncated ? end : null,
			...(input?.savedAs && {
				saved: rows.slice(offset, end).map(({ id, title, savedAs }) => {
					const content = latestRevision(
						state.outputRevisions.filter((row) => row.outputId === id),
					)?.content;
					return {
						id,
						title,
						savedAs: savedAs!,
						fields:
							savedAs === "template" && content?.kind === "document"
								? documentFields(content)
								: [],
					};
				}),
			}),
		};
	},
	"osWorkspaces/outputs/library": (
		input:
			| (SearchCreation & {
					search?: string;
					recoverSearch?: boolean;
					kind?: OsOutput["kind"];
					status?: OsOutput["status"];
					limit?: number;
					includeMakers?: boolean;
			  })
			| undefined,
	) => {
		const limit = input?.limit ?? 50;
		const search = input?.search?.trim();
		const find =
			search && input?.recoverSearch ? searchPhraseMatcher(search) : undefined;
		const outputs = state.outputs.filter(
			(output) =>
				(input?.kind === undefined || output.kind === input.kind) &&
				(input?.status === undefined || output.status === input.status),
		);
		const makers = new Map<
			string,
			{
				kind: Exclude<OsOutput["createdByKind"], "service">;
				id: string;
				name: string;
			}
		>();
		if (input?.includeMakers) {
			for (const output of outputs) {
				const { createdByKind: kind, createdById: id } = output;
				if (kind === "service") continue;
				const tedi = TEDIS.find((row) => row.id === id);
				const name =
					tedi?.displayName ??
					tedi?.name ??
					(id === "dev-operator"
						? "Local operator"
						: id === "local-agent"
							? "Local agent"
							: id === SAMPLE_FILE_CREATOR
								? memberData[1]?.name
								: undefined);
				if (name) makers.set(`${kind}:${id}`, { kind, id, name });
			}
		}
		const rows = outputs
			.filter(
				(output) =>
					(!input?.maker ||
						(output.createdByKind === input.maker.kind &&
							output.createdById === input.maker.id)) &&
					(!input?.createdFrom || output.createdAt >= input.createdFrom) &&
					(!input?.createdBefore || output.createdAt < input.createdBefore),
			)
			.flatMap((output): OsOutputLibraryItem[] => {
				const revision = latestRevision(
					state.outputRevisions.filter((row) => row.outputId === output.id),
				);
				if (!revision)
					throw new RpcError("NOT_FOUND", "Output revision not found");
				const item = localOutputLibraryItem(output, revision);
				if (!search) return [item];
				const content = revision.content;
				if (content.kind === "sheet") {
					for (const [tab, sheet] of content.workbook.sheets.entries()) {
						for (const [row, cells] of sheet.rows.entries()) {
							const column = cells.findIndex((cell) => {
								const text = formatWorkbookNumber(cell, content.workbook);
								return hasWords(text, search) || find?.(text);
							});
							if (column >= 0)
								return [{ ...item, cellLocation: `${tab}:${row}:${column}` }];
						}
					}
				}
				const passages =
					content.kind === "document"
						? content.file
							? (content.file.extract ?? []).map((block) =>
									documentBlockText(block).join(" "),
								)
							: content.richText.content.map((node) =>
									blocksFromRichText({ type: "doc", content: [node] })
										.flatMap(documentBlockText)
										.join(" "),
								)
						: content.kind === "presentation"
							? content.slides.map((slide) =>
									[slide.title, ...slide.bullets].join(" "),
								)
							: [];
				const exactTitle = hasWords(output.title, search);
				const literalPassage = passages.findIndex((line) =>
					hasWords(line, search),
				);
				const index =
					literalPassage >= 0
						? literalPassage
						: passages.findIndex((line) => find?.(line));
				const searchExact =
					(exactTitle && find?.(output.title)?.exact !== false) ||
					(literalPassage >= 0 &&
						find?.(passages[literalPassage]!)?.exact !== false);
				if (index >= 0) {
					const line = passages[index]!;
					const start = Math.max(
						0,
						(find?.(line)?.index ??
							line.toLowerCase().indexOf(searchWords(search)[0] ?? "")) - 72,
					);
					return [
						{
							...item,
							searchExact,
							match: { index, snippet: line.slice(start, start + 280) },
						},
					];
				}
				if (exactTitle || find?.(output.title))
					return [{ ...item, searchExact }];
				const formerTitles =
					state.formerSheetTitles.get(`${output.workspaceId}:${output.id}`) ??
					[];
				const exactFormer = formerTitles.find(
					(title) => hasWords(title, search) && find?.(title)?.exact !== false,
				);
				const formerTitle =
					exactFormer ?? formerTitles.find((title) => find?.(title));
				return formerTitle
					? [{ ...item, formerTitle, searchExact: exactFormer !== undefined }]
					: [];
			});
		if (find)
			rows.sort(
				(left, right) =>
					Number(Boolean(right.searchExact)) -
					Number(Boolean(left.searchExact)),
			);
		return {
			items: rows.slice(0, limit),
			truncated: rows.length > limit,
			...(input?.includeMakers ? { makers: [...makers.values()] } : {}),
		};
	},
	"osWorkspaces/outputs/create": (input: {
		kind: OsOutput["kind"];
		title: string;
		workspaceId?: string;
		content?: OsOutputContentDraft;
		sheetTemplate?: "yearly-budget";
		note?: string;
		lookOutputId?: string;
	}) => {
		if (
			input.sheetTemplate &&
			(input.kind !== "sheet" || input.content !== undefined)
		)
			throw new RpcError(
				"BAD_REQUEST",
				"Choose a sheet template with kind sheet and omit content.",
			);
		const content = input.sheetTemplate ? yearlyBudgetSheet() : input.content;
		if (content?.kind !== input.kind) {
			throw new RpcError(
				"BAD_REQUEST",
				"Content kind must match the output kind",
			);
		}
		const createdAt = now();
		const revision: OsOutputRevision = {
			id: nextId(),
			organizationId: ORG_ID,
			outputId: nextId(),
			revision: 1,
			content: inLook(canonicalizeOutputContent(content), input.lookOutputId),
			note: input.note ?? null,
			producedBy: null,
			accessEnvelope: { version: 1, sources: [] },
			createdByKind: "user",
			createdById: "dev-operator",
			createdAt,
		};
		const output: OsOutput = {
			id: revision.outputId,
			organizationId: ORG_ID,
			workspaceId: input.workspaceId ?? null,
			kind: input.kind,
			title: input.title,
			status: "active",
			currentRevisionId: revision.id,
			createdByKind: "user",
			createdById: "dev-operator",
			createdAt,
			updatedAt: createdAt,
			pinnedAt: null,
			folderPath: null,
		};
		state.outputs.push(output);
		state.outputRevisions.push(revision);
		return { output, revision };
	},
	"osWorkspaces/outputs/get": (input: {
		outputId: string;
		pivotCount?: Omit<PivotCountRead, "offset"> & { offset?: number };
		sheetSelection?: OsSlideSheetSource;
		sheetLink?: { presentationId: string; proof?: string };
	}) => {
		const output = findOutput(input.outputId);
		const currentRevision = latestRevision(
			state.outputRevisions.filter((row) => row.outputId === output.id),
		);
		if (!currentRevision)
			throw new RpcError("NOT_FOUND", "Output revision not found");
		const { content } = currentRevision;
		const { sheetSelection, pivotCount } = input;
		let pivotCountRows = null;
		if (pivotCount && output.kind === "sheet" && output.status === "active") {
			const saved =
				pivotCount.revision === undefined
					? currentRevision
					: state.outputRevisions.find(
							(row) =>
								row.outputId === output.id &&
								row.revision === pivotCount.revision,
						);
			if (!saved)
				throw new RpcError("NOT_FOUND", "Saved workbook version not found");
			if (saved.content.kind === "sheet") {
				const result = readOsWorkbookPivotCount(saved.content.workbook, {
					...pivotCount,
					offset: pivotCount.offset ?? 0,
				});
				if (result) pivotCountRows = { ...result, revision: saved.revision };
			}
		}
		const sheet =
			content.kind === "sheet" && output.status === "active"
				? content.workbook.sheets.find(
						({ id }) => id === sheetSelection?.sheetId,
					)
				: undefined;
		return {
			output,
			currentRevision,
			authoringHomeRun: null,
			...(pivotCount ? { pivotCountRows } : {}),
			...(sheetSelection
				? {
						sheetValues:
							sheet && content.kind === "sheet"
								? slideSheetValues(content.workbook, sheet, sheetSelection)
								: null,
						...(input.sheetLink && !input.sheetLink.proof
							? { sheetLinkProof: "A".repeat(43) }
							: {}),
					}
				: {}),
		};
	},
	// The sample data makes no network requests: every linked image is one grey
	// stand-in. An image stored with a file is kept in memory and read back.
	"osWorkspaces/outputs/image": (input: { outputId: string; url: string }) => {
		findOutput(input.outputId);
		const stored = localOutputAssets.get(`${input.outputId}:${input.url}`);
		if (!stored && input.url.startsWith("tedix-asset:"))
			throw new RpcError("NOT_FOUND", "This file holds no such image");
		return {
			dataUrl:
				stored ??
				`data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 9"><rect width="16" height="9" fill="#d4d4d4"/></svg>')}`,
		};
	},
	"osWorkspaces/outputs/uploadImage": (input: {
		outputId: string;
		dataUrl: string;
	}) => {
		findOutput(input.outputId);
		// Sample handlers answer at once, so this is a plain 256-bit mix of the
		// text and not the SHA-256 the server names an image by.
		let name = "";
		for (let seed = 0; seed < 8; seed++) {
			let hash = 0x811c9dc5 ^ seed;
			for (let index = 0; index < input.dataUrl.length; index++)
				hash = Math.imul(hash ^ input.dataUrl.charCodeAt(index), 0x01000193);
			name += (hash >>> 0).toString(16).padStart(8, "0");
		}
		const reference = `tedix-asset:${name}`;
		localOutputAssets.set(`${input.outputId}:${reference}`, input.dataUrl);
		return { reference };
	},
	"osWorkspaces/outputs/rename": (input: {
		outputId: string;
		title: string;
	}) => {
		const output = findOutput(input.outputId);
		if (output.kind === "sheet" && output.title !== input.title) {
			const key = `${output.workspaceId}:${output.id}`;
			state.formerSheetTitles.set(key, [
				output.title,
				...(state.formerSheetTitles.get(key) ?? []),
			]);
		}
		output.title = input.title;
		output.updatedAt = now();
		return { output };
	},
	"osWorkspaces/outputs/setFolder": ({
		outputId,
		outputIds,
		folderPath,
	}: {
		outputId?: string;
		outputIds?: string[];
		folderPath: string | null;
	}) => {
		const move = (output: OsOutput) => {
			output.folderPath = folderPath;
			output.updatedAt = now();
			return { output };
		};
		if (outputId) return move(findOutput(outputId));
		if (!outputIds?.length)
			throw new RpcError("BAD_REQUEST", "Choose at least one file");
		const applied: { output: OsOutput }[] = [];
		const refused = [];
		for (const id of new Set(outputIds)) {
			const output = state.outputs.find(
				(row) => row.id === id && row.workspaceId,
			);
			if (output) applied.push(move(output));
			else
				refused.push({
					outputId: id,
					code: "NOT_FOUND",
					message: "Output not found",
				});
		}
		return { applied, refused };
	},
	"osWorkspaces/outputs/move": (input: {
		outputId: string;
		workspaceId: string;
	}) => {
		const output = findOutput(input.outputId);
		findWorkspace(input.workspaceId);
		const previousWorkspaceId = output.workspaceId;
		if (previousWorkspaceId !== input.workspaceId) {
			output.workspaceId = input.workspaceId;
			output.updatedAt = now();
		}
		return { output, previousWorkspaceId };
	},
	"osWorkspaces/outputs/previewSheetYearCopy": async (input: {
		outputId: string;
		plan: SheetYearCopyPlan;
	}) => {
		const source = findOutput(input.outputId);
		const current = latestRevision(
			state.outputRevisions.filter((row) => row.outputId === source.id),
		);
		if (current?.content.kind !== "sheet" || source.status !== "active")
			throw new RpcError(
				"BAD_REQUEST",
				"Choose an active Sheet to copy into a new year.",
			);
		const result = (await loadYearCopy())(
			current.content.workbook,
			input.plan,
			current.id,
		);
		if ("error" in result) throw new RpcError("BAD_REQUEST", result.error);
		return result.preview;
	},
	"osWorkspaces/outputs/duplicate": async (input: {
		outputId: string;
		title?: string;
		fields?: Record<string, string>;
		lookOutputId?: string;
		savedAs?: "look" | "template";
		translation?: unknown;
		yearCopy?: { plan: SheetYearCopyPlan; revisionId: string };
	}) => {
		const source = findOutput(input.outputId);
		const current = latestRevision(
			state.outputRevisions.filter((row) => row.outputId === source.id),
		);
		if (!current) throw new RpcError("NOT_FOUND", "Output revision not found");
		const createdAt = now();
		let content = structuredClone(current.content);
		const translation = input.translation !== undefined;
		if (input.yearCopy) {
			if (content.kind !== "sheet" || source.status !== "active")
				throw new RpcError(
					"BAD_REQUEST",
					"Choose an active Sheet to copy into a new year.",
				);
			if (current.id !== input.yearCopy.revisionId)
				throw new RpcError(
					"CONFLICT",
					"The source Sheet changed. Preview the copy again before saving.",
				);
			const result = (await loadYearCopy())(
				content.workbook,
				input.yearCopy.plan,
				current.id,
			);
			if ("error" in result) throw new RpcError("BAD_REQUEST", result.error);
			content = result.content;
		}
		if (translation) {
			const request = documentTranslationInput.safeParse(input.translation);
			if (
				!request.success ||
				content.kind !== "document" ||
				content.file ||
				source.savedAs ||
				input.savedAs ||
				input.fields ||
				input.lookOutputId
			)
				throw new RpcError(
					"BAD_REQUEST",
					"Translate a document, without template or look options.",
				);
			if (
				source.workspaceId !== request.data.workspaceId ||
				current.id !== request.data.sourceRevisionId
			)
				throw new RpcError("CONFLICT", "The German document changed or moved.");
			const translated = translatedDocument(content, request.data);
			if (!translated)
				throw new RpcError(
					"BAD_REQUEST",
					"Review every section and keep the protected names, dates and amounts unchanged.",
				);
			content = translated;
		}
		if (content.kind === "presentation")
			for (const slide of content.deck.slides)
				slide.elements.forEach(dropSlideSheetLink);
		const revision: OsOutputRevision = {
			...current,
			id: nextId(),
			outputId: nextId(),
			revision: 1,
			content: translation
				? content
				: inLook(
						content.kind === "document"
							? input.savedAs
								? savedDocument(content, input.savedAs)
								: fillDocumentFields(content, input.fields ?? {})
							: content,
						input.lookOutputId,
					),
			note: translation
				? `English translation of “${source.title}” (revision ${current.revision})`
				: `Copy of “${source.title}”`,
			createdByKind: "user",
			createdById: "dev-operator",
			createdAt,
		};
		const output: OsOutput = {
			...source,
			id: revision.outputId,
			title:
				input.title ??
				(translation
					? `${source.title.slice(0, 110).trimEnd()} (English)`
					: `${source.title.slice(0, 115).trimEnd()} copy`),
			savedAs: input.savedAs ?? (input.fields ? null : source.savedAs),
			status: "active",
			currentRevisionId: revision.id,
			createdByKind: "user",
			createdById: "dev-operator",
			createdAt,
			updatedAt: createdAt,
		};
		for (const [key, dataUrl] of [...localOutputAssets])
			if (key.startsWith(`${source.id}:`))
				localOutputAssets.set(
					`${output.id}:${key.slice(source.id.length + 1)}`,
					dataUrl,
				);
		state.outputs.push(output);
		state.outputRevisions.push(revision);
		return { output, revision, openFields: [] };
	},
	// Newest first. One exact version carries its content; the list does not.
	"osWorkspaces/outputs/history": (
		input: {
			outputId: string;
			beforeRevision?: number;
			namedOnly?: boolean;
			cell?: SheetHistoryCell;
			previewSheetRestore?: SheetRangeRecovery;
			revision?: number;
			revisionId?: string;
		},
		_origin?: string,
		userId = "dev-operator",
	) => {
		const output = findOutput(input.outputId);
		if (input.previewSheetRestore) {
			const { current, plan } = localSheetRecovery(
				output.id,
				input.previewSheetRestore,
			);
			return {
				revisions: [],
				pending: [],
				nextBeforeRevision: null,
				sheetRestore: { expectedRevision: current.revision, cells: plan.cells },
			};
		}
		const limit = input.cell ? 20 : 50;
		const rows = state.outputRevisions
			.filter(
				(row) =>
					row.outputId === output.id &&
					(!input.namedOnly || !!row.versionName) &&
					(input.revision === undefined || row.revision === input.revision) &&
					(input.revisionId === undefined || row.id === input.revisionId) &&
					(input.beforeRevision === undefined ||
						row.revision < input.beforeRevision),
			)
			.sort((left, right) => right.revision - left.revision)
			.slice(0, limit);
		return {
			revisions: rows.map(({ content, ...metadata }) => {
				const cell = input.cell;
				const workbook =
					content.kind === "sheet" ? content.workbook : undefined;
				const tab = workbook?.sheets.find(({ id }) => id === cell?.sheetId);
				return {
					...metadata,
					...(cell
						? {
								cell:
									tab && workbook
										? sheetCellHistoryValue(
												tab.rows[cell.row]?.[cell.column],
												workbook,
											)
										: null,
							}
						: {}),
					...(input.revision === undefined && !input.revisionId
						? {}
						: { content }),
					...(metadata.createdByKind === "user"
						? {
								author: {
									name:
										localSharePeople.find(
											(person) => person.userId === metadata.createdById,
										)?.name ?? "Local Owner",
									self: userId === metadata.createdById,
								},
							}
						: {}),
				};
			}),
			nextBeforeRevision:
				!input.revision && !input.revisionId && rows.length === limit
					? rows.at(-1)!.revision
					: null,
			pending: [],
			...(output.kind === "sheet" && {
				canNameVersions: output.status === "active",
			}),
		};
	},
	"osWorkspaces/outputs/nameRevision": (input: unknown) => {
		const { outputId, revision, name } = nameOutputRevisionInput.parse(input);
		const output = findOutput(outputId);
		if (output.kind !== "sheet" || output.status !== "active")
			throw new RpcError(
				"BAD_REQUEST",
				"Open an active Sheet to name a version.",
			);
		const row = state.outputRevisions.find(
			(row) => row.outputId === outputId && row.revision === revision,
		);
		if (!row)
			throw new RpcError(
				"NOT_FOUND",
				"That Sheet version is no longer available.",
			);
		row.versionName = name;
		return { revision, name };
	},
	"osWorkspaces/outputs/revise": (input: {
		outputId: string;
		content: OsOutputContentDraft;
		note?: string;
		expectedRevision?: number;
		expectedRevisionId?: string;
	}) => {
		const output = findOutput(input.outputId);
		if (input.content.kind !== output.kind) {
			throw new RpcError(
				"BAD_REQUEST",
				"Content kind must match the output kind",
			);
		}
		const current = latestRevision(
			state.outputRevisions.filter((row) => row.outputId === output.id),
		);
		const currentNumber = current?.revision ?? 0;
		if (
			(input.expectedRevision !== undefined &&
				input.expectedRevision !== currentNumber) ||
			(input.expectedRevisionId !== undefined &&
				input.expectedRevisionId !== current?.id)
		) {
			throw revisionConflict(
				input.expectedRevision ?? currentNumber,
				current?.revision ?? null,
			);
		}
		const revision: OsOutputRevision = {
			id: nextId(),
			organizationId: ORG_ID,
			outputId: output.id,
			revision: currentNumber + 1,
			content: canonicalizeOutputContent(input.content),
			note: input.note ?? null,
			producedBy: null,
			accessEnvelope: null,
			createdByKind: "user",
			createdById: "dev-operator",
			createdAt: now(),
		};
		state.outputRevisions.push(revision);
		output.currentRevisionId = revision.id;
		output.updatedAt = revision.createdAt;
		noteLocalFileSave(output.workspaceId);
		return { status: "saved" as const, output, revision };
	},
	"osWorkspaces/outputs/patch": (
		input: {
			outputId: string;
			baseRevision: number;
			patch: OutputPatch;
			restoreFromRevision?: number;
			note?: string;
		},
		_origin?: string,
		userId = "dev-operator",
	) => {
		const output = findOutput(input.outputId);
		const revisions = state.outputRevisions.filter(
			(row) => row.outputId === output.id,
		);
		const current = latestRevision(revisions);
		const started = revisions.find(
			(row) => row.revision === input.baseRevision,
		);
		if (!current || !started)
			throw revisionConflict(input.baseRevision, current?.revision ?? null);
		if (input.restoreFromRevision !== undefined) {
			if (started !== current)
				throw revisionConflict(input.baseRevision, current.revision);
			if (
				!revisions.some(
					(row) =>
						row.revision === input.restoreFromRevision &&
						row.revision < current.revision,
				)
			)
				throw new RpcError("NOT_FOUND", "The earlier version is unavailable.");
		}
		if (input.patch.kind !== output.kind)
			throw new RpcError(
				"BAD_REQUEST",
				"The patch kind must match the output kind",
			);
		const base = editableLocalContent(started.content);
		const theirs = editableLocalContent(current.content);
		let mine: OsOutputContent;
		try {
			mine = applyOutputPatch(base, input.patch, LOCAL_OUTPUT_PROJECTIONS);
		} catch (error) {
			throw new RpcError(
				"BAD_REQUEST",
				error instanceof Error ? error.message : "The patch does not fit",
			);
		}
		let next = mine;
		if (started !== current) {
			// Someone saved since: changes to different parts both land.
			const merged = mergeOutputContent(
				base,
				mine,
				theirs,
				LOCAL_OUTPUT_PROJECTIONS,
			);
			if (!merged.ok)
				throw new RpcError("CONFLICT", "Revision conflict", {
					expectedRevision: input.baseRevision,
					currentRevision: current.revision,
					parts: merged.conflicts,
				});
			next = merged.content;
		}
		const revision: OsOutputRevision = {
			id: nextId(),
			organizationId: ORG_ID,
			outputId: output.id,
			revision: current.revision + 1,
			content: next,
			note: input.note ?? null,
			producedBy: null,
			accessEnvelope: null,
			createdByKind: "user",
			createdById: userId,
			createdAt: now(),
		};
		state.outputRevisions.push(revision);
		output.currentRevisionId = revision.id;
		output.updatedAt = revision.createdAt;
		noteLocalFileSave(output.workspaceId);
		return {
			output,
			revision: {
				id: revision.id,
				revision: revision.revision,
				createdAt: revision.createdAt,
			},
			mergedWith: started === current ? null : current.revision,
			continuesBurst: false,
			catchUp: diffOutputContent(mine, next),
		};
	},
	"osWorkspaces/outputs/changes": (input: {
		outputId: string;
		sinceRevision: number;
	}) => {
		const output = findOutput(input.outputId);
		const revisions = state.outputRevisions.filter(
			(row) => row.outputId === output.id,
		);
		const current = latestRevision(revisions);
		if (!current) throw new RpcError("NOT_FOUND", "OS output not found");
		const answer = {
			output,
			revision: {
				id: current.id,
				revision: current.revision,
				createdAt: current.createdAt,
				createdByKind: current.createdByKind,
				savedByName:
					output.kind === "sheet" &&
					current.revision === input.sinceRevision + 1 &&
					current.createdById === "dev-operator"
						? "Local operator"
						: null,
			},
		};
		if (input.sinceRevision >= current.revision)
			return { ...answer, patch: null };
		const since = revisions.find((row) => row.revision === input.sinceRevision);
		const content = editableLocalContent(current.content);
		if (!since || since.content.kind !== content.kind)
			return { ...answer, patch: null, content };
		return {
			...answer,
			patch: diffOutputContent(editableLocalContent(since.content), content),
		};
	},
	"osWorkspaces/outputs/setSheetRange": async (input: {
		outputId: string;
		startRow: number;
		startColumn: number;
		cells: (string | number | boolean | null)[][];
		note?: string;
		restoreFrom?: SheetRangeRecovery;
		expectedWorkspaceId?: string;
		expectedRevision?: number;
		source?: SheetCellSource | null;
	}) => {
		const output = findOutput(input.outputId);
		const current = latestRevision(
			state.outputRevisions.filter((row) => row.outputId === output.id),
		);
		if (!current || current.content.kind !== "sheet")
			throw new RpcError("BAD_REQUEST", "Range writes need a sheet output");
		if (
			input.source !== undefined &&
			(input.expectedRevision === undefined ||
				input.cells.length > 1 ||
				(input.cells[0]?.length ?? 0) > 1)
		)
			throw new RpcError(
				"BAD_REQUEST",
				"A source edit targets one cell and needs the expected revision.",
			);
		if (
			input.expectedRevision !== undefined &&
			input.expectedRevision !== current.revision
		)
			throw revisionConflict(input.expectedRevision, current.revision);
		if (
			input.expectedWorkspaceId &&
			output.workspaceId !== input.expectedWorkspaceId
		)
			throw new RpcError("CONFLICT", "This file moved to another workspace.");
		const recovery = input.restoreFrom;
		let content;
		let note = input.note;
		if (recovery) {
			if (
				input.expectedRevision === undefined ||
				input.cells.length ||
				input.source !== undefined
			)
				throw new RpcError(
					"BAD_REQUEST",
					"Send the preview's expected revision and restore the range separately.",
				);
			const { plan } = localSheetRecovery(output.id, recovery);
			if (!plan.cells.length)
				throw new RpcError(
					"BAD_REQUEST",
					"There are no values to replace in this range.",
				);
			content = await plan.apply();
			note = `Restored ${workbookRangeText(recovery.range)} from version ${recovery.revision}`;
		} else {
			const { columns } = current.content;
			for (const cells of input.cells) {
				if (input.startColumn + cells.length > columns.length)
					throw new RpcError("BAD_REQUEST", "The range exceeds the columns");
			}
			try {
				content = applySheetRange(
					current.content,
					input.startRow,
					input.startColumn,
					input.cells,
					undefined,
					input.source,
				);
			} catch (error) {
				if (!(error instanceof SheetSourceEditError)) throw error;
				throw new RpcError("BAD_REQUEST", error.message);
			}
		}
		const revision: OsOutputRevision = {
			id: nextId(),
			organizationId: ORG_ID,
			outputId: output.id,
			revision: current.revision + 1,
			content,
			note: note ?? null,
			producedBy: null,
			accessEnvelope: null,
			createdByKind: "user",
			createdById: "dev-operator",
			createdAt: now(),
		};
		state.outputRevisions.push(revision);
		output.currentRevisionId = revision.id;
		output.updatedAt = revision.createdAt;
		noteLocalFileSave(output.workspaceId);
		return { output, revision };
	},
	"osWorkspaces/outputs/export": (
		input: Parameters<typeof exportLocalOutput>[0],
		origin = "http://localhost",
	) => exportLocalOutput(input, origin),
	"osWorkspaces/outputs/downloadZip": (
		input: unknown,
		origin = "http://localhost",
	) => downloadLocalOutputZip(input, origin),
	"osWorkspaces/outputs/archive": (
		input:
			| { outputId: string; expectedRevisionId?: string }
			| {
					folder: { workspaceId: string; path: string; expectedCount: number };
			  },
	) => {
		if (!("folder" in input)) {
			const output = findOutput(input.outputId);
			if (
				input.expectedRevisionId &&
				(output.status !== "active" ||
					output.currentRevisionId !== input.expectedRevisionId)
			)
				throw new RpcError(
					"CONFLICT",
					"The file changed before it could be archived.",
				);
			return archiveFile(output);
		}
		const { workspaceId, path, expectedCount } = input.folder;
		findWorkspace(workspaceId);
		const files = activeFolderFiles(workspaceId, path);
		if (files.length !== expectedCount)
			throw new RpcError(
				"CONFLICT",
				"The number of files changed. Review the new count before archiving.",
			);
		const folderArchive = { id: crypto.randomUUID(), path };
		return {
			applied: files.map((file) => {
				file.folderArchive = folderArchive;
				return archiveFile(file);
			}),
			refused: [],
		};
	},
	"osWorkspaces/outputs/previewArchivedFolder": ({
		workspaceId,
		archiveId,
	}: z.infer<typeof ArchivedFolderInputSchema>) => {
		const rows = state.outputs.filter(
			(file) =>
				file.status === "archived" &&
				file.workspaceId === workspaceId &&
				file.folderArchive?.id === archiveId,
		);
		const folder = rows[0]?.folderArchive;
		if (!folder)
			throw new RpcError(
				"NOT_FOUND",
				"No files in this archive are available to you.",
			);
		return {
			folder,
			files: rows.map(
				({ id, title, folderPath, currentRevisionId, updatedAt }) => ({
					id,
					title,
					folderPath: folderPath ?? null,
					revisionId: currentRevisionId,
					updatedAt,
				}),
			),
		};
	},
	"osWorkspaces/outputs/restore": (
		input: z.infer<typeof OutputRestoreSelectionSchema>,
	) => {
		const restoreFile = (output: OsOutput) => {
			if (output.status === "archived") {
				output.status = "active";
				output.folderArchive = null;
				output.updatedAt = now();
			}
			return { output };
		};
		if (input.folder) {
			const { workspaceId, archiveId, files } = input.folder;
			const applied = [];
			const refused = [];
			for (const file of files) {
				const output = state.outputs.find(({ id }) => id === file.id);
				if (
					output?.workspaceId !== workspaceId ||
					output.folderArchive?.id !== archiveId ||
					output.status !== "archived"
				)
					refused.push({
						outputId: file.id,
						code: "NOT_FOUND",
						message: "This file is no longer available to you in this archive.",
					});
				else if (
					output.updatedAt !== file.updatedAt ||
					output.currentRevisionId !== file.revisionId
				)
					refused.push({
						outputId: file.id,
						code: "CONFLICT",
						message:
							"This file changed after the preview. Review the archive again before restoring it.",
					});
				else applied.push(restoreFile(output));
			}
			return { applied, refused };
		}
		if (input.outputIds)
			return {
				applied: input.outputIds.map((id) => restoreFile(findOutput(id))),
				refused: [],
			};
		return restoreFile(findOutput(input.outputId!));
	},
	"osWorkspaces/collaboration/list": (input: {
		workspaceId: string;
		documentType?: OsCollaborationProposal["documentType"];
		documentId?: string;
		statuses?: OsCollaborationProposal["status"][];
		limit?: number;
	}) => {
		const items = state.collaborationProposals
			.filter(
				(row) =>
					row.workspaceId === input.workspaceId &&
					(input.documentType === undefined ||
						row.documentType === input.documentType) &&
					(input.documentId === undefined ||
						row.documentId === input.documentId) &&
					(input.statuses === undefined || input.statuses.includes(row.status)),
			)
			.slice(0, input.limit ?? 50);
		return { items, truncated: false };
	},
	"osWorkspaces/collaboration/get": (input: { proposalId: string }) => ({
		proposal: findCollaborationProposal(input.proposalId),
	}),
	"osWorkspaces/collaboration/create": (input: {
		workspaceId: string;
		documentType: OsCollaborationProposal["documentType"];
		documentId: string;
		sourceKind: OsCollaborationProposal["sourceKind"];
		sourceId: string;
		content: OsCollaborationProposal["content"];
	}) => {
		findWorkspace(input.workspaceId);
		const currentRevision =
			input.documentType === "gadget"
				? latestRevision(
						state.gadgetRevisions.filter(
							(row) =>
								row.gadgetId ===
								findGadget(input.workspaceId, input.documentId).id,
						),
					)
				: latestRevision(
						state.outputRevisions.filter(
							(row) => row.outputId === findOutput(input.documentId).id,
						),
					);
		if (!currentRevision) {
			throw new RpcError("CONFLICT", "Document has no immutable base revision");
		}
		const createdAt = now();
		const proposal: OsCollaborationProposal = {
			id: nextId(),
			organizationId: ORG_ID,
			workspaceId: input.workspaceId,
			documentType: input.documentType,
			documentId: input.documentId,
			baseRevisionId: currentRevision.id,
			baseRevision: currentRevision.revision,
			status: "open",
			sourceKind: input.sourceKind,
			sourceId: input.sourceId,
			content:
				input.documentType === "gadget"
					? input.content
					: (canonicalizeOutputContent(
							input.content as OsOutputContent,
						) as OsCollaborationProposal["content"]),
			sequence: 0,
			createdByKind: "external_agent",
			createdById: "local-agent",
			createdAt,
			updatedAt: createdAt,
			decisionRationale: null,
			decisionEvidenceRefs: [],
			decidedByKind: null,
			decidedById: null,
			decidedAt: null,
			mergeRationale: null,
			mergeEvidenceRefs: [],
			mergedByKind: null,
			mergedById: null,
			mergedAt: null,
			resultRevisionId: null,
			resultRevision: null,
		};
		state.collaborationProposals.push(proposal);
		return { proposal };
	},
	"osWorkspaces/collaboration/updatePreview": (input: {
		proposalId: string;
		expectedSequence: number;
		content: OsCollaborationProposal["content"];
	}) => {
		const proposal = findCollaborationProposal(input.proposalId);
		if (
			proposal.status !== "open" ||
			proposal.sequence !== input.expectedSequence
		) {
			throw new RpcError("CONFLICT", "Proposal preview changed");
		}
		proposal.content =
			proposal.documentType === "gadget"
				? input.content
				: (canonicalizeOutputContent(
						input.content as OsOutputContent,
					) as OsCollaborationProposal["content"]);
		proposal.sequence += 1;
		proposal.updatedAt = now();
		return { proposal };
	},
	"osWorkspaces/collaboration/accept": (input: {
		proposalId: string;
		expectedSequence: number;
		rationale: string;
		evidenceRefs?: string[];
	}) => {
		const proposal = findCollaborationProposal(input.proposalId);
		if (
			proposal.status !== "open" ||
			proposal.sequence !== input.expectedSequence
		) {
			throw new RpcError("CONFLICT", "Proposal preview changed");
		}
		proposal.status = "accepted";
		proposal.decisionRationale = input.rationale;
		proposal.decisionEvidenceRefs = input.evidenceRefs ?? [];
		proposal.decidedByKind = "user";
		proposal.decidedById = "dev-operator";
		proposal.decidedAt = now();
		proposal.updatedAt = proposal.decidedAt;
		return { proposal };
	},
	"osWorkspaces/collaboration/reject": (input: {
		proposalId: string;
		expectedSequence: number;
		rationale: string;
		evidenceRefs?: string[];
	}) => {
		const proposal = findCollaborationProposal(input.proposalId);
		if (
			(proposal.status !== "open" && proposal.status !== "accepted") ||
			proposal.sequence !== input.expectedSequence
		) {
			throw new RpcError("CONFLICT", "Proposal preview changed");
		}
		proposal.status = "rejected";
		proposal.decisionRationale = input.rationale;
		proposal.decisionEvidenceRefs = input.evidenceRefs ?? [];
		proposal.decidedByKind = "user";
		proposal.decidedById = "dev-operator";
		proposal.decidedAt = now();
		proposal.updatedAt = proposal.decidedAt;
		return { proposal };
	},
	"osWorkspaces/collaboration/merge": (input: {
		proposalId: string;
		expectedSequence: number;
		rationale: string;
		evidenceRefs?: string[];
	}) => {
		const proposal = findCollaborationProposal(input.proposalId);
		if (
			proposal.status !== "accepted" ||
			proposal.sequence !== input.expectedSequence
		) {
			throw new RpcError("CONFLICT", "Proposal is not accepted");
		}
		const createdAt = now();
		const revisionId = nextId();
		const revisionNumber = proposal.baseRevision + 1;
		const revision =
			proposal.documentType === "gadget"
				? (() => {
						const gadget = findGadget(
							proposal.workspaceId,
							proposal.documentId,
						);
						if (gadget.currentRevisionId !== proposal.baseRevisionId) {
							throw revisionConflict(proposal.baseRevision, revisionNumber);
						}
						// A runtime app draft carries its manifest and files together.
						const draft = proposal.content as {
							manifest?: OsGadgetRevision["manifest"];
							files?: AppRuntimeFiles;
						};
						const isAppDraft =
							typeof draft.manifest === "object" &&
							typeof draft.files === "object";
						if (isAppDraft) state.gadgetCode[revisionId] = draft.files!;
						const next: OsGadgetRevision = {
							id: revisionId,
							organizationId: ORG_ID,
							gadgetId: gadget.id,
							revision: revisionNumber,
							manifest: isAppDraft
								? draft.manifest!
								: (proposal.content as OsGadgetRevision["manifest"]),
							sourceArtifactRef: null,
							createdByKind: "user",
							createdById: "dev-operator",
							createdAt,
						};
						state.gadgetRevisions.push(next);
						gadget.currentRevisionId = revisionId;
						gadget.updatedAt = createdAt;
						return next;
					})()
				: (() => {
						const output = findOutput(proposal.documentId);
						if (output.currentRevisionId !== proposal.baseRevisionId) {
							throw revisionConflict(proposal.baseRevision, revisionNumber);
						}
						const next: OsOutputRevision = {
							id: revisionId,
							organizationId: ORG_ID,
							outputId: output.id,
							revision: revisionNumber,
							content: canonicalizeOutputContent(
								proposal.content as OsOutputContentDraft,
							),
							note: input.rationale,
							producedBy: null,
							accessEnvelope: null,
							createdByKind: "user",
							createdById: "dev-operator",
							createdAt,
						};
						state.outputRevisions.push(next);
						output.currentRevisionId = revisionId;
						output.updatedAt = createdAt;
						return next;
					})();
		proposal.status = "merged";
		proposal.mergeRationale = input.rationale;
		proposal.mergeEvidenceRefs = input.evidenceRefs ?? [];
		proposal.mergedByKind = "user";
		proposal.mergedById = "dev-operator";
		proposal.mergedAt = createdAt;
		proposal.resultRevisionId = revisionId;
		proposal.resultRevision = revisionNumber;
		proposal.updatedAt = createdAt;
		return { proposal, revision };
	},
} satisfies Record<
	string,
	(input: never, origin?: string, userId?: string) => unknown
>;

function localSheetRecovery(
	outputId: string,
	{ revision, range }: SheetRangeRecovery,
) {
	const revisions = state.outputRevisions.filter(
		(row) => row.outputId === outputId,
	);
	const current = latestRevision(revisions);
	const saved = revisions.find((row) => row.revision === revision);
	if (
		!current ||
		!saved ||
		revision >= current.revision ||
		current.content.kind !== "sheet" ||
		saved.content.kind !== "sheet"
	)
		throw new RpcError("BAD_REQUEST", "Choose an earlier sheet version.");
	try {
		return {
			current,
			plan: planSheetRangeRecovery(current.content, saved.content, range),
		};
	} catch (error) {
		if (!(error instanceof SheetRecoveryError)) throw error;
		throw new RpcError("BAD_REQUEST", error.message);
	}
}
