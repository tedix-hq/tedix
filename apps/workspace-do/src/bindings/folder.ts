import {
	callLocalFolder,
	type FolderChange,
	type FolderChangePreview,
	isSecretFolderFile,
	LocalFolderRefusal,
	type LocalFolderConfig,
	type LocalFolderMethod,
} from "@tedix/api-contract/schemas/local-folder";
import {
	CallRefusedError,
	wrapBinding,
} from "@tedix/agent-governance/wrap-binding";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { FOLDER_SECRET_RESOURCE } from "../approval-modes";
import type { BindingDeps } from "../bindings";
import { CallNotApplied } from "../call-failure";
import { bindingCommon } from "./common";

export type FolderPort = <T>(
	op: LocalFolderMethod | "preview",
	input: Record<string, unknown>,
) => Promise<T>;

/** The chosen folder of this workspace, for the calls of one chat. */
export function folderPort(
	config: LocalFolderConfig,
	workspaceId: string,
	chat: string,
): FolderPort {
	return async (op, input) => {
		try {
			return await callLocalFolder(config, { workspaceId, chat, op, input });
		} catch (error) {
			if (error instanceof LocalFolderRefusal)
				throw new CallNotApplied(error.message);
			throw error;
		}
	};
}

const previews = new WeakMap<CallRefusedError, FolderChangePreview>();

/** The lines a held change to a file of the folder would replace. */
export function folderPreviewOf(
	error: CallRefusedError,
): FolderChangePreview | undefined {
	return previews.get(error);
}

/** The file a card is about. */
export function folderTarget(binding: string, request: unknown) {
	return binding === "folder" &&
		isRecord(request) &&
		typeof request.path === "string"
		? { id: request.path, title: request.path }
		: null;
}

/** What `write` and `edit` return, for the finished card. */
export function folderChangeOf(value: unknown): FolderChange | null {
	return isRecord(value) &&
		typeof value.changeId === "string" &&
		typeof value.path === "string"
		? {
				changeId: value.changeId,
				path: value.path,
				created: value.created === true,
			}
		: null;
}

/** The files of the folder the person chose. Only "Tedix on this Mac" has one. */
export function buildFolderBinding(deps: BindingDeps) {
	const common = bindingCommon(deps);
	const send = async (op: LocalFolderMethod, input: unknown) => {
		if (!deps.folder)
			throw new CallNotApplied("This workspace has no folder on a Mac.");
		return deps.folder<unknown>(op, isRecord(input) ? input : {});
	};
	const method = (op: LocalFolderMethod) => (input?: unknown) =>
		send(op, input);
	const read = { riskTier: "read", blastRadius: "none" } as const;
	const change = {
		riskTier: "bounded_write",
		blastRadius: "single_resource",
	} as const;
	const reads = wrapBinding(
		{ list: method("list"), search: method("search"), read: method("read") },
		{
			...common,
			resource: "folder",
			methods: { list: read, search: read, read },
		},
	);
	const secrets = wrapBinding(
		{ read: method("read") },
		{ ...common, resource: FOLDER_SECRET_RESOURCE, methods: { read } },
	);
	const changes = wrapBinding(
		{ write: method("write"), edit: method("edit") },
		{
			...common,
			resource: "folder",
			methods: { write: change, edit: change },
		},
	);
	const changing = (op: "write" | "edit") => async (input: unknown) => {
		try {
			return await changes[op](input);
		} catch (error) {
			// The person decides on the lines, and a change that cannot be made
			// is refused before anyone is asked.
			if (
				error instanceof CallRefusedError &&
				error.decision.verdict === "needs_approval" &&
				deps.folder
			)
				previews.set(
					error,
					await deps.folder("preview", isRecord(input) ? input : {}),
				);
			throw error;
		}
	};
	return {
		list: reads.list,
		search: reads.search,
		read: (input: unknown) =>
			isRecord(input) &&
			typeof input.path === "string" &&
			isSecretFolderFile(input.path)
				? secrets.read(input)
				: reads.read(input),
		write: changing("write"),
		edit: changing("edit"),
	};
}
