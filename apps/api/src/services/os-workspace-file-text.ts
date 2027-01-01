import {
	workspaceFileKey,
	type WorkspaceFileManifest,
} from "@tedix/api-contract/schemas/workspace-files";
import {
	decodeTextFile,
	WORKSPACE_FILE_TEXT_MAX_CHARS,
	workspaceFileExtractMaxBytes,
	workspaceFileTextFormat,
	workspaceFileTextKey,
	WorkspaceFileTextSchema,
	type WorkspaceFileText,
} from "@tedix/api-contract/utils/workspace-file-text";
import { announceOsWorkspaceChange } from "@tedix/db/queries/os-workspace-events";
import { indexCurrentOutputBody } from "@tedix/db/queries/workspace-feed/output-body-search";
import type { DbQueryClient } from "@tedix/db/query-client";
import { localPdfReader } from "#local-pdf-reader";
import { isCredentialFreeLocalDemo } from "../lib/organization-mcp-gateway-local-demo";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { readWorkspaceFileManifest } from "../lib/workspace-file-manifest";
import {
	readWorkspaceFileContent,
	storeWorkspaceFileText,
	type PdfToMarkdown,
} from "../lib/workspace-files";
import {
	convertDocumentToMarkdown,
	DocumentConversionFailed,
} from "./document-conversion";

/** PDF text through a conversion route the organization's Providers admit. */
function pdfConverter(
	env: CloudflareEnv,
	organizationId: string,
): PdfToMarkdown {
	const readLocal = localPdfReader;
	if (readLocal && isCredentialFreeLocalDemo(env)) {
		const port = (
			env as CloudflareEnv & { TEDIX_LOCAL_SCAN_READER_PORT?: string }
		).TEDIX_LOCAL_SCAN_READER_PORT;
		return (blob, _name, signal) => readLocal(blob, signal, port);
	}
	return async (blob, name, signal) => {
		try {
			const converted = await convertDocumentToMarkdown(
				env,
				{ organizationId, surface: "workspace-file" },
				{ name, blob },
				{ signal },
			);
			return converted.data;
		} catch (error) {
			if (error instanceof DocumentConversionFailed)
				throw new Error("PDF text conversion failed");
			throw error;
		}
	};
}

export function readFileText(env: CloudflareEnv, file: WorkspaceFileManifest) {
	return readWorkspaceFileContent(
		env,
		workspaceFileKey(file.organizationId, file.workspaceId, file.resourceId),
		file,
		pdfConverter(env, file.organizationId),
	);
}

/** Office previews need their blocks at save time; PDF previews use the original bytes. */
export async function readWorkspaceFilePreview(
	env: CloudflareEnv,
	manifest: WorkspaceFileManifest,
) {
	const { filename, mimeType } = manifest;
	const format = workspaceFileTextFormat(filename, mimeType);
	if (!format || format === "pdf" || format === "text") return undefined;
	const content = await readFileText(env, manifest);
	if (content.text) await storeWorkspaceFileText(env, manifest, content.text);
	return content;
}

type FileRevision = {
	organizationId: string;
	workspaceId: string;
	outputId: string;
	id: string;
	resourceId?: string;
};

export async function readSearchText(
	env: CloudflareEnv,
	file: WorkspaceFileManifest,
	options: { keep: boolean } = { keep: true },
) {
	const { organizationId, workspaceId, resourceId, filename, mimeType, size } =
		file;
	const format = workspaceFileTextFormat(filename, mimeType);
	if (!format || size > workspaceFileExtractMaxBytes(format)) return;
	const key = workspaceFileKey(organizationId, workspaceId, resourceId);
	if (format === "text" || format === "csv") {
		const object = await env.SKILL_ARTIFACTS.get(key);
		if (!object || object.size !== size) return;
		return decodeTextFile(new Uint8Array(await object.arrayBuffer()));
	}
	const kept = await env.R2_BUCKET.get(
		workspaceFileTextKey(organizationId, workspaceId, resourceId),
	);
	if (kept) {
		const parsed = WorkspaceFileTextSchema.safeParse(await kept.json());
		if (parsed.success && parsed.data.status === "text")
			return parsed.data.text;
	}
	const { text } = await readFileText(env, file);
	if (text && options.keep) await storeWorkspaceFileText(env, file, text);
	return text?.status === "text" ? text.text : undefined;
}

/** File text as search keeps it. */
export function searchableFileText(text: string) {
	return text
		.slice(0, WORKSPACE_FILE_TEXT_MAX_CHARS)
		.replaceAll("\u0000", "")
		.replace(/\r\n?/g, "\n")
		.trim();
}

const LISTING_WAITS_MS = [0, 500, 1_000, 2_000, 4_000, 8_000];

/** Index only the saved revision of the upload's own preview, never another file reference. */
export async function indexWorkspaceFileRevision(
	env: CloudflareEnv,
	db: DbQueryClient,
	revision: FileRevision,
	manifest?: WorkspaceFileManifest,
	extracted?: WorkspaceFileText | null,
) {
	const { organizationId, workspaceId, outputId } = revision;
	try {
		const file =
			manifest ??
			(await readWorkspaceFileManifest(
				env,
				organizationId,
				workspaceId,
				revision.resourceId ?? outputId,
			));
		if (!file || (file.versionOfOutputId ?? file.resourceId) !== outputId)
			return;
		if (extracted && extracted.status !== "text") return;
		const text = extracted?.text ?? (await readSearchText(env, file));
		if (!text) return;
		const searchable = searchableFileText(text);
		if (!searchable) return;
		// The workspace lists a new upload shortly after it is saved, often later
		// than the text of an Office file is ready.
		for (const wait of LISTING_WAITS_MS) {
			if (wait) await scheduler.wait(wait);
			if (await indexCurrentOutputBody(db, revision, searchable, workspaceId)) {
				await announceOsWorkspaceChange(db, workspaceId, "files");
				return;
			}
		}
		console.warn("workspace_file_search_index_missed", { outputId });
	} catch (error) {
		console.warn("workspace_file_search_index_failed", {
			outputId,
			exception: safeExceptionTopology(error),
		});
	}
}
