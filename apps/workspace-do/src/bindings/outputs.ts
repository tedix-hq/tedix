import type { RevisionRef, UndoPlan } from "@tedix/agent-governance/types";
import { wrapBinding } from "@tedix/agent-governance/wrap-binding";
import {
	OsOutputContentInputSchema,
	type OsOutputContentInput,
} from "@tedix/api-contract/schemas/os-output-content";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import { applyDocumentBlockPatch } from "@tedix/api-contract/utils/document-patch";
import type { BindingDeps } from "../bindings";
import type { OutputDetail, OutputSummary } from "../data-port";
import { fileActionWrite } from "../file-actions";
import {
	FILE_TEXT_PART_CHARS,
	encodedLength,
	fileTextLines,
	fileTextUnavailable,
	readTextPart,
	searchTextLines,
} from "../file-text";
import { bindingCommon, fileActionFor } from "./common";

function revisionRef(output: OutputSummary | OutputDetail | null | undefined) {
	return output?.revisionId ? { revisionId: output.revisionId } : undefined;
}

export function buildOutputsBindings(deps: BindingDeps) {
	const common = bindingCommon(deps);
	const data = deps.data;
	const fileAction = fileActionFor(deps);

	// The lines of an uploaded file's text, or the reason it has none.
	const fileText = async (input: { outputId?: unknown }) => {
		if (typeof input?.outputId !== "string" || !input.outputId)
			throw new Error("Name the file by its outputId");
		const output = await data.getOutput(input.outputId);
		const chatFile = output?.content
			? null
			: await deps.chatFile?.(input.outputId);
		if (!output?.content && !chatFile)
			throw new Error("File not found or unavailable");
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
			throw new Error(
				"This is not an uploaded file. Read it with env.outputs.get(outputId).",
			);
		const content = await data.readFileText(file);
		const named = {
			outputId: input.outputId,
			title: output?.title ?? chatFile?.filename ?? input.outputId,
		};
		return content?.status === "text"
			? { named, lines: fileTextLines(content.text) }
			: { named, reason: fileTextUnavailable(content) };
	};
	const outputs = {
		rename: fileAction("outputs", "rename"),
		archive: fileAction("outputs", "archive"),
		restore: fileAction("outputs", "restore"),
		move: fileAction("outputs", "move"),
		duplicate: fileAction("outputs", "duplicate"),
		list: (options?: {
			kind?: OutputSummary["kind"];
			status?: OutputSummary["status"];
		}) => data.listOutputs(options),
		get: (outputId: string) => data.getOutput(outputId),
		viewImage: async (input: { outputId: string }) => {
			if (typeof input?.outputId !== "string" || !input.outputId)
				throw new Error("Name the image by its outputId");
			if (!deps.viewOutputImage)
				throw new Error(
					"Output images can only be viewed during a chat code run",
				);
			const output = await data.getOutput(input.outputId);
			if (output?.status !== "active")
				throw new Error("Output not found or unavailable");
			const file = output.content?.kind === "document" && output.content.file;
			if (!file) throw new Error("This Output is not an uploaded image");
			await deps.viewOutputImage(output.id, file);
			return { outputId: output.id, title: output.title };
		},
		readFileText: async (input: {
			outputId: string;
			startLine?: number;
			lineCount?: number;
			startChar?: number;
		}) => {
			const file = await fileText(input);
			if (!file.lines)
				return { readable: false as const, ...file.named, reason: file.reason };
			return {
				readable: true as const,
				...file.named,
				...readTextPart(file.lines, input, FILE_TEXT_PART_CHARS, encodedLength),
			};
		},
		searchFileText: async (input: {
			outputId: string;
			query: string;
			startLine?: number;
		}) => {
			const file = await fileText(input);
			if (!file.lines)
				return { readable: false as const, ...file.named, reason: file.reason };
			return {
				readable: true as const,
				...file.named,
				...searchTextLines(file.lines, input),
			};
		},
		create: (input: { title: string; content: OsOutputContentInput }) =>
			data.createOutput({ ...input, actorId: deps.actor.id }),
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
			throw new Error("Document not found or unavailable");
		return { ...output, content: output.content };
	};
	const documents = {
		read: readDocument,
		replace: async (input: {
			outputId: string;
			expectedRevision: number;
			content: unknown;
		}) => {
			await readDocument(input);
			const content = canonicalizeOutputContent(
				OsOutputContentInputSchema.parse(input.content),
			);
			if (content.kind !== "document")
				throw new Error("Expected document content");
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
			ops: unknown;
		}) => {
			const output = await readDocument(input);
			return data.reviseOutput({
				outputId: input.outputId,
				expectedRevision: input.expectedRevision,
				content: applyDocumentBlockPatch(output.content, input.ops),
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
				replace: documentWrite,
				edit: documentWrite,
			},
		}),
		outputs: wrapBinding(outputs, {
			...common,
			resource: "output",
			methods: {
				rename: fileActionWrite,
				archive: fileActionWrite,
				restore: fileActionWrite,
				move: fileActionWrite,
				duplicate: fileActionWrite,
				list: { riskTier: "read", blastRadius: "none" },
				get: { riskTier: "read", blastRadius: "none" },
				viewImage: { riskTier: "read", blastRadius: "none" },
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
