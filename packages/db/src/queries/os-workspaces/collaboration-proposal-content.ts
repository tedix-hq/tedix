import { OsAppDraftContentSchema } from "@tedix/api-contract/schemas/os-blueprint-export-upgrade";

/**
 * A gadget proposal is either a bare manifest or, for a runtime app, an object
 * with the manifest and its source files. The merge records the manifest on
 * the revision and the files in `os_gadget_code`; the files never land in the
 * manifest column.
 */
export function splitGadgetProposalContent(content: string): {
	manifest: string;
	code: { files: string; codeLength: number } | null;
} {
	let parsed: unknown;
	try {
		parsed = JSON.parse(content);
	} catch {
		return { manifest: content, code: null };
	}
	if (
		typeof parsed !== "object" ||
		parsed === null ||
		Array.isArray(parsed) ||
		!("manifest" in parsed) ||
		!("files" in parsed)
	) {
		return { manifest: content, code: null };
	}
	const { manifest, files } = parsed as { manifest: unknown; files: unknown };
	if (
		typeof manifest !== "object" ||
		manifest === null ||
		typeof files !== "object" ||
		files === null ||
		Array.isArray(files)
	) {
		return { manifest: content, code: null };
	}
	const codeLength = Object.values(
		files as Record<string, unknown>,
	).reduce<number>(
		(sum, text) => sum + (typeof text === "string" ? text.length : 0),
		0,
	);
	return {
		manifest: JSON.stringify(manifest),
		code: { files: JSON.stringify(files), codeLength },
	};
}

export function getAppDraftSourceBlueprintRevisionId(content: string) {
	const draft = OsAppDraftContentSchema.safeParse(JSON.parse(content));
	return draft.success ? draft.data.sourceBlueprintRevisionId : undefined;
}
