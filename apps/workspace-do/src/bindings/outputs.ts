import { CallNotApplied, parseInput } from "../call-failure";
import {
	WORKSPACE_IMAGE_ASPECT_RATIOS,
	WORKSPACE_IMAGE_MIME_TYPES,
	type WorkspaceGenerateImage,
	type WorkspaceSaveImage,
	type WorkspaceSavedImage,
} from "@tedix/api-contract/schemas/workspace-image";
import type { RevisionRef, UndoPlan } from "@tedix/agent-governance/types";
import { wrapBinding } from "@tedix/agent-governance/wrap-binding";
import {
	OsOutputContentInputSchema,
	type OsOutputContentInput,
} from "@tedix/api-contract/schemas/os-output-content";
import { OsDocumentLookSchema } from "@tedix/api-contract/schemas/os-output-document";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import { withDocumentLook } from "@tedix/api-contract/utils/os-document-template";
import { applyDocumentBlockPatch } from "@tedix/api-contract/utils/document-patch";
import type { BindingDeps } from "../bindings";
import type { OutputDetail, OutputSummary } from "../data-port";
import { readSavedFiles } from "../saved-files";
import { fileActionDestroy, fileActionWrite } from "../file-actions";
import {
	FILE_TEXT_PART_CHARS,
	encodedLength,
	fileTextLines,
	fileTextUnavailable,
	readTextPart,
	searchTextLines,
} from "../file-text";
import { readFileSource } from "../file-source";
import { bindingCommon, fileActionFor } from "./common";
import { SheetYearCopyPlanSchema } from "@tedix/api-contract/schemas/os-sheet-year-copy";
import { z } from "zod";

const DATA_URL = /^data:(image\/[a-z.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/i;
// Leave space for three small files and their metadata in one code result.
const OPEN_FILE_TEXT_CHARS = 8_000;

function requiredTitle(title: unknown) {
	if (typeof title !== "string" || !title.trim())
		throw new CallNotApplied("Give the picture a short title");
	return title.trim().slice(0, 200);
}

/** Picture bytes as an app step returns them: MCP image content or a data URL. */
function savedImageInput(image: unknown): {
	mimeType: WorkspaceSaveImage["mimeType"];
	dataBase64: string;
} {
	const [type, data] =
		typeof image === "string"
			? (DATA_URL.exec(image)?.slice(1) ?? [])
			: image && typeof image === "object"
				? [
						(image as { mimeType?: unknown }).mimeType,
						(image as { data?: unknown }).data,
					]
				: [];
	const mimeType =
		typeof type === "string"
			? type.toLowerCase() === "image/jpg"
				? "image/jpeg"
				: type.toLowerCase()
			: "";
	if (
		!(WORKSPACE_IMAGE_MIME_TYPES as readonly string[]).includes(mimeType) ||
		typeof data !== "string" ||
		!data
	)
		throw new CallNotApplied(
			"Pass image as { data, mimeType } with base64 PNG, JPEG, WebP or GIF bytes, or as a data:image URL",
		);
	return {
		mimeType: mimeType as WorkspaceSaveImage["mimeType"],
		dataBase64: data,
	};
}

function revisionRef(output: OutputSummary | OutputDetail | null | undefined) {
	return output?.revisionId ? { revisionId: output.revisionId } : undefined;
}

export function buildOutputsBindings(deps: BindingDeps) {
	const common = bindingCommon(deps);
	const data = deps.data;
	const fileAction = fileActionFor(deps);

	const uploadedText = async (
		file: Parameters<typeof data.readFileText>[0],
	) => {
		const content = await data.readFileText(file);
		return content?.status === "text"
			? { lines: fileTextLines(content.text), format: content.format }
			: { reason: fileTextUnavailable(content) };
	};
	const withFileText = async <T extends OutputDetail>(output: T) => {
		const file = output.content?.kind === "document" && output.content.file;
		if (!file) return output;
		const text = await uploadedText(file);
		return {
			...output,
			fileText: text.lines
				? {
						readable: true as const,
						format: text.format,
						...readTextPart(
							text.lines,
							{},
							OPEN_FILE_TEXT_CHARS,
							encodedLength,
						),
					}
				: { readable: false as const, reason: text.reason },
		};
	};

	// The lines of an uploaded file's text, or the reason it has none.
	const fileText = async (input: {
		outputId?: unknown;
		chatOnly?: boolean;
	}) => {
		if (typeof input?.outputId !== "string" || !input.outputId)
			throw new CallNotApplied("Name the file by its outputId");
		const output = input.chatOnly ? null : await data.getOutput(input.outputId);
		const chatFile =
			output?.content || input.chatOnly === false
				? null
				: await deps.chatFile?.(input.outputId);
		if (!output?.content && !chatFile)
			throw new CallNotApplied("File not found or unavailable");
		const file = chatFile
			? {
					workspaceId: chatFile.workspaceId,
					resourceId: chatFile.resourceId,
					chatOnly: true as const,
				}
			: output?.content?.kind === "document"
				? output.content.file
				: undefined;
		if (!file)
			throw new CallNotApplied(
				"This is not an uploaded file. Read it with env.outputs.get(outputId).",
			);
		const named = {
			outputId: input.outputId,
			title: output?.title ?? chatFile?.filename ?? input.outputId,
		};
		return {
			named,
			revision: chatFile ? 1 : output?.revisionId ? output.revision : undefined,
			chatFile,
			...(await uploadedText(file)),
		};
	};
	// A saved or generated picture goes under the answer too. The file is
	// already saved, so running out of picture room does not undo that.
	const showSaved = async (saved: WorkspaceSavedImage) => {
		const output = await data.getOutput(saved.outputId);
		const file = output?.content?.kind === "document" && output.content.file;
		if (!file || !deps.showOutputImage) return false;
		return deps
			.showOutputImage({ outputId: saved.outputId, title: saved.title }, file)
			.then(
				() => true,
				() => false,
			);
	};
	const outputs = {
		previewSheetYearCopy: async (raw: unknown) => {
			const { outputId, plan } = parseInput(
				z.object({ outputId: z.uuid(), plan: SheetYearCopyPlanSchema }),
				raw,
			);
			const source = await data.getOutput(outputId);
			if (
				source?.content?.kind !== "sheet" ||
				source.status !== "active" ||
				!source.revisionId
			)
				throw new CallNotApplied("Choose an active Sheet in this workspace.");
			const { prepareSheetYearCopy } =
				await import("@tedix/api-contract/utils/sheet-year-copy");
			const result = prepareSheetYearCopy(
				source.content.workbook,
				plan,
				source.revisionId,
			);
			if ("error" in result) throw new CallNotApplied(result.error);
			return result.preview;
		},
		sourceStatus: async (input?: { outputId?: string }) => {
			const items = (await data.fileSourceStatus?.()) ?? [];
			return input?.outputId
				? items.filter((file) => file.outputId === input.outputId)
				: items;
		},
		rename: fileAction("outputs", "rename"),
		nameRevision: fileAction("outputs", "nameRevision"),
		archive: fileAction("outputs", "archive"),
		restore: fileAction("outputs", "restore"),
		move: fileAction("outputs", "move"),
		duplicate: fileAction("outputs", "duplicate"),
		draftAgenda: fileAction("outputs", "draftAgenda"),
		setFolder: fileAction("outputs", "setFolder"),
		renameFolder: fileAction("outputs", "renameFolder"),
		deleteFolder: fileAction("outputs", "deleteFolder"),
		pin: fileAction("outputs", "pin"),
		delete: fileAction("outputs", "delete"),
		export: fileAction("outputs", "export"),
		downloadZip: fileAction("outputs", "downloadZip"),
		history: async (input: {
			outputId: string;
			beforeRevision?: number;
			namedOnly?: boolean;
		}) => {
			const versions = await data.listOutputVersions(
				input.outputId,
				input.beforeRevision,
				input.namedOnly === true,
			);
			if (!versions)
				throw new CallNotApplied("Output not found or unavailable");
			return versions;
		},
		readRevision: async (input: { outputId: string; revision: number }) => {
			const content = await data.readStagedOutputBase(
				input.outputId,
				input.revision,
			);
			if (!content)
				throw new CallNotApplied("That version is not found or unavailable");
			return { outputId: input.outputId, revision: input.revision, content };
		},
		list: (options?: {
			kind?: OutputSummary["kind"];
			status?: OutputSummary["status"];
		}) => data.listOutputs(options),
		get: async (outputId: string) => {
			const output = await data.getOutput(outputId);
			return output ? withFileText(output) : output;
		},
		viewImage: async (input: { outputId: string }) => {
			if (typeof input?.outputId !== "string" || !input.outputId)
				throw new CallNotApplied("Name the image by its outputId");
			if (!deps.viewOutputImage)
				throw new CallNotApplied(
					"Output images can only be viewed during a chat code run",
				);
			const output = await data.getOutput(input.outputId);
			const chatFile = output ? null : await deps.chatFile?.(input.outputId);
			if (chatFile) {
				await deps.viewOutputImage(input.outputId, {
					workspaceId: chatFile.workspaceId,
					resourceId: chatFile.resourceId,
				});
				return { outputId: input.outputId, title: chatFile.filename };
			}
			if (output?.status !== "active")
				throw new CallNotApplied("Output not found or unavailable");
			const file = output.content?.kind === "document" && output.content.file;
			if (!file)
				throw new CallNotApplied("This Output is not an uploaded image");
			await deps.viewOutputImage(output.id, file);
			return { outputId: output.id, title: output.title };
		},
		showImage: async (input: { outputId: string }) => {
			if (typeof input?.outputId !== "string" || !input.outputId)
				throw new CallNotApplied("Name the picture by its outputId");
			if (!deps.showOutputImage)
				throw new CallNotApplied("Pictures can only be shown in a chat answer");
			const output = await data.getOutput(input.outputId);
			if (output?.status !== "active")
				throw new CallNotApplied("Output not found or unavailable");
			const file = output.content?.kind === "document" && output.content.file;
			if (!file)
				throw new CallNotApplied("This Output is not a saved picture file");
			await deps.showOutputImage(
				{ outputId: output.id, title: output.title },
				file,
			);
			return { outputId: output.id, title: output.title, shown: true };
		},
		saveImage: async (input: { title: string; image: unknown }) => {
			if (!deps.saveImage)
				throw new CallNotApplied(
					"Pictures can be saved only on a message a signed-in person sent",
				);
			const image = savedImageInput(input?.image);
			const saved = await deps.saveImage({
				title: requiredTitle(input?.title),
				...image,
			});
			return { ...saved, shown: await showSaved(saved) };
		},
		generateImage: async (input: {
			prompt: string;
			title: string;
			aspectRatio?: string;
		}) => {
			if (!deps.generateImage)
				throw new CallNotApplied(
					"Pictures can be generated only on a message a signed-in person sent",
				);
			if (typeof input?.prompt !== "string" || !input.prompt.trim())
				throw new CallNotApplied("Describe the picture in prompt");
			const aspectRatio =
				input.aspectRatio as WorkspaceGenerateImage["aspectRatio"];
			if (aspectRatio && !WORKSPACE_IMAGE_ASPECT_RATIOS.includes(aspectRatio))
				throw new CallNotApplied(
					`aspectRatio must be one of ${WORKSPACE_IMAGE_ASPECT_RATIOS.join(", ")}`,
				);
			const saved = await deps.generateImage({
				title: requiredTitle(input.title),
				prompt: input.prompt,
				...(aspectRatio ? { aspectRatio } : {}),
			});
			return { ...saved, shown: await showSaved(saved) };
		},
		readFileText: async (input: {
			outputId: string;
			startLine?: number;
			lineCount?: number;
			startChar?: number;
			chatOnly?: boolean;
		}) => {
			const file = await fileText(input);
			if (!file.lines)
				return { readable: false as const, ...file.named, reason: file.reason };
			return {
				readable: true as const,
				...file.named,
				revision: file.revision,
				format: file.format,
				...readTextPart(file.lines, input, FILE_TEXT_PART_CHARS, encodedLength),
			};
		},
		searchFileText: async (input: {
			outputId: string;
			query: string;
			startLine?: number;
			chatOnly?: boolean;
		}) => {
			const file = await fileText(input);
			if (!file.lines)
				return { readable: false as const, ...file.named, reason: file.reason };
			return {
				readable: true as const,
				...file.named,
				revision: file.revision,
				format: file.format,
				...searchTextLines(file.lines, input),
			};
		},
		readFileSource: async (input: Parameters<typeof readFileSource>[0]) => {
			const file = await fileText(input);
			if (file.revision === undefined)
				throw new CallNotApplied("The file has no saved version to cite.");
			return readFileSource(input, file);
		},
		create: async (input: {
			title: string;
			content: OsOutputContentInput;
			lookOutputId?: string;
			asTaskResult?: boolean;
			taskResultVersion?: number;
		}) => {
			// Small models leave this out; the schema's own words do not help them.
			if (!input.content?.kind)
				throw new CallNotApplied(
					'The file needs content, for example { title: "Note", content: { kind: "document", blocks: [{ type: "paragraph", text: "…" }] } } or { title: "List", content: { kind: "sheet", columns: ["Item"], rows: [["Tea"]] } }.',
				);
			let { content } = input;
			if (input.lookOutputId) {
				const document = canonicalizeOutputContent(
					parseInput(OsOutputContentInputSchema, content),
				);
				if (document.kind !== "document")
					throw new CallNotApplied("Only a document can take a saved look");
				content = withDocumentLook(
					document,
					await savedLook(input.lookOutputId),
				);
			}
			const file = {
				title: input.title,
				content,
				actorId: deps.actor.id,
			};
			if (input.asTaskResult !== true) return data.createOutput(file);
			if (file.content?.kind !== "document" || !deps.createTaskResult)
				throw new CallNotApplied(
					"Only a document created from a person's task-page chat can be handed in here.",
				);
			return deps.createTaskResult(file, input.taskResultVersion);
		},
		revise: (input: {
			outputId: string;
			content: OsOutputContentInput;
			expectedRevision: number;
			note?: string;
		}) => data.reviseOutput({ ...input, actorId: deps.actor.id }),
	};
	const readDocument = async (input: { outputId: string }) => {
		const output = await data.getOutput(input.outputId);
		if (!output || output.content?.kind !== "document")
			throw new CallNotApplied("Document not found or unavailable");
		return { ...output, content: output.content };
	};
	const savedLook = async (lookOutputId: string) => {
		const source = await data.getOutput(lookOutputId, { embedLookLogo: true });
		const look =
			source?.savedAs === "look" &&
			source.status === "active" &&
			source.content?.kind === "document"
				? source.content.appearance?.look
				: undefined;
		if (!look)
			throw new CallNotApplied(
				"Saved look not found. Use an id from looks in env.documents.listSaved()",
			);
		return look;
	};
	const documents = {
		listSaved: async () => ({
			// Said here because a small model reports the file as made after
			// this read, which is the last thing before its answer.
			next: "Nothing is made yet. Make the file now in another run_code: env.outputs.duplicate for a template of this kind, otherwise env.outputs.create with lookOutputId.",
			...(await readSavedFiles(data)),
		}),
		read: async (input: { outputId: string }) =>
			withFileText(await readDocument(input)),
		replace: async (input: {
			outputId: string;
			expectedRevision: number;
			content: unknown;
		}) => {
			await readDocument(input);
			const content = canonicalizeOutputContent(
				parseInput(OsOutputContentInputSchema, input.content),
			);
			if (content.kind !== "document")
				throw new CallNotApplied("Expected document content");
			return data.reviseOutput({
				outputId: input.outputId,
				expectedRevision: input.expectedRevision,
				content,
				actorId: deps.actor.id,
			});
		},
		edit: async (input: {
			outputId: string;
			expectedRevision: number;
			ops?: unknown;
			lookOutputId?: string;
			orientation?: "portrait" | "landscape";
		}) => {
			const output = await readDocument(input);
			const orientation = parseInput(
				OsDocumentLookSchema.shape.orientation,
				input.orientation,
			);
			const look = input.lookOutputId
				? await savedLook(input.lookOutputId)
				: undefined;
			const edited =
				(look || orientation) &&
				(input.ops === undefined ||
					(Array.isArray(input.ops) && input.ops.length === 0))
					? output.content
					: applyDocumentBlockPatch(output.content, input.ops);
			const next = look ? withDocumentLook(edited, look) : edited;
			return data.reviseOutput({
				outputId: input.outputId,
				expectedRevision: input.expectedRevision,
				content: orientation
					? withDocumentLook(next, { ...next.appearance?.look, orientation })
					: next,
				actorId: deps.actor.id,
			});
		},
	};
	const documentWrite = {
		riskTier: "bounded_write" as const,
		blastRadius: "single_resource" as const,
		before: async (args: unknown[]) =>
			revisionRef(
				await data.getOutput((args[0] as { outputId: string }).outputId),
			),
		after: async (_args: unknown[], result: unknown) =>
			revisionRef(result as OutputDetail),
		undo: (
			_args: unknown[],
			_result: unknown,
			before?: RevisionRef,
		): UndoPlan | undefined =>
			before ? { kind: "rollback_revision", toRevision: before } : undefined,
	};

	return {
		documents: wrapBinding(documents, {
			...common,
			resource: "output",
			methods: {
				read: { riskTier: "read", blastRadius: "none" },
				listSaved: { riskTier: "read", blastRadius: "none" },
				replace: documentWrite,
				edit: documentWrite,
			},
		}),
		outputs: wrapBinding(outputs, {
			...common,
			resource: "output",
			methods: {
				rename: fileActionWrite,
				nameRevision: fileActionWrite,
				archive: fileActionWrite,
				restore: fileActionWrite,
				move: fileActionWrite,
				duplicate: fileActionWrite,
				previewSheetYearCopy: { riskTier: "read", blastRadius: "none" },
				draftAgenda: fileActionWrite,
				setFolder: fileActionWrite,
				renameFolder: fileActionWrite,
				pin: fileActionWrite,
				deleteFolder: fileActionDestroy,
				delete: fileActionDestroy,
				// Makes a download of a saved version; no file in the workspace changes.
				export: { riskTier: "read", blastRadius: "none" },
				downloadZip: { riskTier: "read", blastRadius: "none" },
				history: { riskTier: "read", blastRadius: "none" },
				readRevision: { riskTier: "read", blastRadius: "none" },
				list: { riskTier: "read", blastRadius: "none" },
				get: { riskTier: "read", blastRadius: "none" },
				viewImage: { riskTier: "read", blastRadius: "none" },
				showImage: { riskTier: "read", blastRadius: "none" },
				saveImage: {
					riskTier: "bounded_write",
					blastRadius: "single_resource",
				},
				generateImage: {
					riskTier: "bounded_write",
					blastRadius: "single_resource",
				},
				readFileSource: { riskTier: "read", blastRadius: "none" },
				sourceStatus: { riskTier: "read", blastRadius: "none" },
				readFileText: { riskTier: "read", blastRadius: "none" },
				searchFileText: { riskTier: "read", blastRadius: "none" },
				create: {
					riskTier: "bounded_write",
					blastRadius: "single_resource",
					after: async (_args: unknown[], result: unknown) =>
						revisionRef(result as OutputDetail),
				},
				revise: {
					riskTier: "bounded_write",
					blastRadius: "single_resource",
					before: async (args: unknown[]) => {
						const input = args[0] as { outputId: string };
						return revisionRef(await data.getOutput(input.outputId));
					},
					after: async (_args: unknown[], result: unknown) =>
						revisionRef(result as OutputDetail),
					undo: (
						_args: unknown[],
						_result: unknown,
						before?: RevisionRef,
					): UndoPlan | undefined =>
						before
							? { kind: "rollback_revision", toRevision: before }
							: undefined,
				},
			},
		}),
	};
}
