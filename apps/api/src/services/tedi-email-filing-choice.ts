export type FilingWorkspace = {
	id: string;
	name: string;
	folders: string[];
};

type FilingCandidate = {
	filename: string | null;
	contentType: string | null;
	sender: string;
	receivedAt: string | null;
};

type FilingChoice = {
	workspaceId: string;
	folderPath: string | null;
	fileName: string;
	reason: string;
};

function isImage(candidate: Pick<FilingCandidate, "contentType">) {
	return candidate.contentType?.startsWith("image/") === true;
}

function extensionOf(filename: string | null) {
	return /\.[a-z0-9]{1,8}$/i.exec(filename ?? "")?.[0].toLowerCase() ?? "";
}

/** A plain file name that keeps the mailed file's extension. */
function cleanFileName(proposed: string, original: string | null) {
	const extension = extensionOf(original);
	let stem = proposed
		.normalize("NFC")
		.replace(/[\x00-\x1f\x7f-\x9f/\\]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (extension && stem.toLowerCase().endsWith(extension))
		stem = stem.slice(0, -extension.length);
	stem = stem.replace(/^\.+/, "").slice(0, 120).trim();
	return `${stem || "Attachment"}${extension}`;
}

/** Date, sender and kind: "2026-12-30 acme attachment.pdf". */
export function plainFileName(candidate: FilingCandidate) {
	const domain = candidate.sender.split("@")[1] ?? candidate.sender;
	const who = domain.split(".").slice(0, -1).join(".") || domain;
	const date = /^\d{4}-\d{2}-\d{2}/.exec(candidate.receivedAt ?? "")?.[0];
	return cleanFileName(
		[date, who, isImage(candidate) ? "photo" : "attachment"]
			.filter(Boolean)
			.join(" "),
		candidate.filename,
	);
}

/** Use only the media category and writable folders to choose a destination. */
export function suggestFilingPlace(
	media: Pick<FilingCandidate, "contentType">,
	workspaces: [FilingWorkspace, ...FilingWorkspace[]],
): Omit<FilingChoice, "fileName"> {
	const folderName = isImage(media) ? "Photos" : "Mail attachments";
	const leaf = (folder: string) => folder.split("/").at(-1)?.toLowerCase();
	for (const workspace of workspaces) {
		const folder = workspace.folders.find(
			(path) => leaf(path) === folderName.toLowerCase(),
		);
		if (folder)
			return {
				workspaceId: workspace.id,
				folderPath: folder,
				reason: `${workspace.name} already has the folder ${folder}.`,
			};
	}
	return {
		workspaceId: workspaces[0].id,
		folderPath: folderName,
		reason: `No available workspace has a folder called ${folderName} yet.`,
	};
}
