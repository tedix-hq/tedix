import { CallNotApplied, parseInput } from "./call-failure";
import {
	WorkspaceFileActionSchema,
	type WorkspaceFileAction,
	type WorkspaceFileUndo,
} from "@tedix/api-contract/schemas/workspace-file-action";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { FolderArchiveSelectionSchema } from "@tedix/api-contract/schemas/os-output-bulk";
import type { UndoPlan } from "@tedix/agent-governance/types";

const fileBindings = {
	outputs: {
		kind: "output",
		id: "outputId",
		methods: [
			"rename",
			"nameRevision",
			"archive",
			"restore",
			"move",
			"duplicate",
			"draftAgenda",
			"setFolder",
			"pin",
			"delete",
			"export",
			"downloadZip",
			"renameFolder",
			"deleteFolder",
		],
	},
	apps: { kind: "app", id: "appId", methods: ["rename", "archive", "restore"] },
	resources: {
		kind: "resource",
		id: "resourceId",
		methods: ["rename", "remove", "setWorkspaceIcon", "saveChatFile"],
	},
} as const;

export function folderArchiveTitle(input: unknown) {
	const folder = FolderArchiveSelectionSchema.safeParse(input);
	if (!folder.success) return undefined;
	const { path, expectedCount } = folder.data;
	return `Archive “${path}” and its ${expectedCount} ${expectedCount === 1 ? "file" : "files"}`;
}

export function isWorkspaceFileAction(
	binding: string,
	method: string,
): binding is keyof typeof fileBindings {
	const entry = fileBindings[binding as keyof typeof fileBindings];
	return (
		(entry?.methods as readonly string[] | undefined)?.includes(method) ?? false
	);
}

/** File actions with no way back. They never run without the person's answer. */
export function isIrreversibleFileAction(binding: string, method: string) {
	return (
		binding === "outputs" && (method === "delete" || method === "deleteFolder")
	);
}

export function isWorkspaceFileOperation(resource: string, method: string) {
	return Object.values(fileBindings).some(
		(entry) =>
			entry.kind === resource &&
			(entry.methods as readonly string[]).includes(method),
	);
}

export function parseWorkspaceFileAction(
	binding: keyof typeof fileBindings,
	method: string,
	input: unknown,
): WorkspaceFileAction {
	const { kind, id } = fileBindings[binding];
	const fields = isRecord(input) ? input : {};
	if (
		binding === "outputs" &&
		(method === "archive" || method === "restore") &&
		fields.folder !== undefined
	) {
		if (fields.outputId !== undefined || fields.outputIds !== undefined)
			throw new CallNotApplied(
				"Supply only one of outputId, outputIds or folder",
			);
		return parseInput(WorkspaceFileActionSchema, {
			kind: method === "archive" ? "folderArchive" : "folderRestore",
			method,
			folder: fields.folder,
		});
	}
	if (method === "setWorkspaceIcon")
		return parseInput(WorkspaceFileActionSchema, {
			kind: "workspace",
			method: "setIcon",
			resourceId: fields.resourceId,
		});
	if (method === "saveChatFile")
		return parseInput(WorkspaceFileActionSchema, {
			kind: "chatFile",
			method: "save",
			resourceId: fields.resourceId,
			versionOfOutputId: fields.versionOfOutputId,
		});
	if (method === "downloadZip")
		return parseInput(WorkspaceFileActionSchema, {
			kind: "outputZip",
			method,
			selection: {
				outputIds: fields.outputIds,
				folderPath: fields.folderPath,
			},
		});
	const { title, name, workspaceId, folderPath, pinned, format } = fields;
	const copy =
		method === "duplicate"
			? {
					fields: fields.fields,
					lookOutputId: fields.lookOutputId,
					savedAs: fields.savedAs,
					translation: fields.translation,
				}
			: {};
	if (binding === "outputs" && fields.outputIds !== undefined) {
		if (fields.outputId !== undefined)
			throw new CallNotApplied("Supply either outputId or outputIds");
		return parseInput(WorkspaceFileActionSchema, {
			kind: "outputBatch",
			method,
			outputIds: fields.outputIds,
			workspaceId,
			folderPath,
		});
	}
	if (method === "renameFolder" || method === "deleteFolder")
		return parseInput(WorkspaceFileActionSchema, {
			kind: "folder",
			method: method === "renameFolder" ? "rename" : "delete",
			from: fields.from,
			to: fields.to,
			path: fields.path,
		});
	return parseInput(WorkspaceFileActionSchema, {
		kind,
		method,
		id: fields[id],
		title,
		name,
		revision: fields.revision,
		workspaceId,
		folderPath,
		pinned,
		format,
		includeComments: fields.includeComments,
		includeSuggestions: fields.includeSuggestions,
		...copy,
	});
}

/** A saved attachment is named by this chat's own record of where it was sent. */
export function withChatLocation(
	action: WorkspaceFileAction,
	conversationId: string,
	chatFileSequence: (
		conversationId: string,
		resourceId: string,
	) => number | undefined,
): WorkspaceFileAction {
	if (action.kind !== "chatFile") return action;
	const seq = chatFileSequence(conversationId, action.resourceId);
	if (seq === undefined)
		throw new CallNotApplied("That file is not attached to this chat");
	return { ...action, chat: { conversationId, seq } };
}

/** Deleting a file for good, or a folder's grouping, has no way back. */
export const fileActionDestroy = {
	riskTier: "high_impact_write",
	blastRadius: "single_resource",
	destructive: true,
} as const;

export const fileActionWrite = {
	riskTier: "bounded_write",
	blastRadius: "single_resource",
	undo: (_args: unknown[], value: unknown): UndoPlan | undefined => {
		if (!isRecord(value)) return undefined;
		const undo = value.undo as WorkspaceFileUndo | undefined;
		if (undo)
			return {
				kind: "compensating_call",
				call: {
					resource: undo.action.kind,
					operation: undo.action.method,
					args: [undo],
				},
			};
	},
} as const;
