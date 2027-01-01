import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { WorkspaceDataPort } from "./data-port";
import type { SqlEventLedger } from "./event-ledger";

/** What a step does to the one file it names: "Reading budget.csv". */
const READ_AND_EDIT = {
	read: "Reading",
	replace: "Editing",
	edit: "Editing",
};
const FILE_VERBS: Record<string, Record<string, string>> = {
	outputs: {
		get: "Reading",
		readFileSource: "Checking a passage in",
		readFileText: "Reading",
		searchFileText: "Searching",
		viewImage: "Viewing",
		showImage: "Showing",
		saveImage: "Saving",
		generateImage: "Generating",
		revise: "Editing",
		rename: "Renaming",
		archive: "Archiving",
		restore: "Restoring",
		move: "Moving",
		duplicate: "Duplicating",
		draftAgenda: "Drafting the next agenda from",
		setFolder: "Filing",
		pin: "Pinning",
		delete: "Permanently deleting",
		export: "Exporting",
		history: "Reading versions of",
		readRevision: "Reading an earlier version of",
	},
	folder: { read: "Reading", write: "Writing", edit: "Editing" },
	documents: READ_AND_EDIT,
	sheets: { ...READ_AND_EDIT, filter: "Filtering", convert: "Converting" },
	presentations: READ_AND_EDIT,
	apps: { readFile: "Reading", editFile: "Editing", writeFile: "Writing" },
	resources: { readDriveFile: "Reading" },
};
const MACHINE_FILE_VERBS: Record<string, string> = {
	read_file: "Reading",
	read_image: "Viewing",
	write_file: "Writing",
	edit_file: "Editing",
};
const FILE_NAME_CHARS = 80;
const DRIVE_NAMES = 500;

/** The verb for a step on one file; undefined when the step is not on a file. */
export function fileVerb(
	binding: string,
	method: string,
	input: unknown,
): string | undefined {
	if (binding === "machine" && method === "call")
		return isRecord(input) && typeof input.tool === "string"
			? MACHINE_FILE_VERBS[input.tool]
			: undefined;
	return FILE_VERBS[binding]?.[method];
}

function shortName(name: unknown): string | undefined {
	if (typeof name !== "string") return undefined;
	const line = name.replace(/\s+/g, " ").trim();
	return line.length > FILE_NAME_CHARS
		? `${line.slice(0, FILE_NAME_CHARS - 1)}…`
		: line || undefined;
}

/** `src/client.tsx` → `client.tsx`. */
function baseName(path: unknown): string | undefined {
	return typeof path === "string"
		? shortName(path.split("/").findLast(Boolean))
		: undefined;
}

/**
 * Finds the name of the file a step is about to read or change, so the chat
 * can say it. Naming never decides anything: a file that cannot be named
 * leaves the step its plain label, and the call itself reports the problem.
 */
export function createStepFiles(
	events: Pick<SqlEventLedger, "chatFile">,
	reportFailure: (error: unknown) => void,
) {
	// Drive is asked by id, so its names are kept from what this chat was shown.
	const driveNames = new Map<string, string>();
	const driveKey = (conversationId: string, resource: unknown, file: unknown) =>
		JSON.stringify([conversationId, resource, file ?? null]);
	function keepDriveName(key: string, name: unknown) {
		const short = shortName(name);
		if (!short) return undefined;
		if (driveNames.size >= DRIVE_NAMES) driveNames.clear();
		driveNames.set(key, short);
		return short;
	}

	async function before(
		data: Pick<WorkspaceDataPort, "outputTitle">,
		conversationId: string,
		binding: string,
		method: string,
		args: readonly unknown[],
	): Promise<string | undefined> {
		// `outputs.get` takes the id itself; every other call takes an object.
		const [first] = args;
		const input = isRecord(first) ? first : {};
		if (method === "create" && (binding === "outputs" || binding === "apps"))
			return shortName(binding === "apps" ? input.name : input.title);
		if (!fileVerb(binding, method, first)) return undefined;
		if (binding === "machine")
			return baseName(isRecord(input.input) ? input.input.path : undefined);
		if (binding === "apps" || binding === "folder") return baseName(input.path);
		if (binding === "resources")
			return driveNames.get(
				driveKey(conversationId, input.resourceId, input.fileId),
			);
		if (method === "saveImage" || method === "generateImage")
			return shortName(input.title);
		const id = typeof first === "string" ? first : input.outputId;
		if (typeof id !== "string" || !id) return undefined;
		try {
			return shortName(
				events.chatFile(conversationId, id)?.title ??
					(await data.outputTitle(id)),
			);
		} catch (error) {
			reportFailure(error);
			return undefined;
		}
	}

	/** The name a connected Drive's answer gives; other steps have theirs. */
	function after(
		conversationId: string,
		binding: string,
		method: string,
		input: unknown,
		value: unknown,
	): string | undefined {
		if (binding !== "resources" || !isRecord(input) || !isRecord(value))
			return undefined;
		if (method === "listDriveFiles" && Array.isArray(value.items))
			for (const item of value.items)
				if (isRecord(item))
					keepDriveName(
						driveKey(conversationId, input.resourceId, item.id),
						item.name,
					);
		if (method !== "readDriveFile" || !isRecord(value.file)) return undefined;
		return keepDriveName(
			driveKey(conversationId, input.resourceId, input.fileId),
			value.file.name,
		);
	}

	return { before, after };
}
