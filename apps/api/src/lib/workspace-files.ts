import {
	WorkspaceFileManifestSchema,
	workspaceFileKey,
	type WorkspaceFileManifest,
} from "@tedix/api-contract/schemas/workspace-files";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import type { OsDocumentBlock } from "@tedix/api-contract/schemas/os-output-document";
import { getOsWorkspaceResourceCopy } from "@tedix/db/queries/os-workspaces/resources";
import type { DbQueryClient } from "@tedix/db/query-client";
import { officeExtractBlocks } from "@tedix/api-contract/utils/office-file-blocks";
import { readOfficeFile } from "@tedix/api-contract/utils/office-file-read";
import {
	WORKSPACE_FILE_EXTRACT_MAX_BYTES,
	boundedFileText,
	officeFileText,
	workspaceFileTextFormat,
	workspaceFileTextKey,
	type WorkspaceFileText,
} from "@tedix/api-contract/utils/workspace-file-text";
import { DataResidencyError } from "../services/data-residency";
import { DocumentConversionRefusal } from "../services/document-conversion";
import { readOutputRevisionRow } from "../services/workspace-output-storage-reads";
import { splitConvertedPdf } from "../workflows/content-ingestion-pdf";
import {
	validatedWorkspaceFileMime,
	workspaceFileInlineMime,
} from "./workspace-file-validation";

export {
	verifyWorkspaceFileSignature,
	workspaceFileInlineMime,
	workspaceFileMimeMatches,
	workspaceFilePartSize,
	workspaceFileSignature,
} from "./workspace-file-validation";

export async function readWorkspaceFileManifest(
	env: Pick<CloudflareEnv, "SKILL_ARTIFACTS">,
	org: string,
	workspace: string,
	resource: string,
) {
	const key = `${workspaceFileKey(org, workspace, resource)}.json`;
	const object = await env.SKILL_ARTIFACTS.get(key);
	if (!object) return null;
	const stored = await object.json<unknown>().catch((error: unknown) => {
		if (!(error instanceof SyntaxError)) throw error;
		return undefined;
	});
	const parsed = WorkspaceFileManifestSchema.safeParse(stored);
	if (!parsed.success) {
		console.warn("Invalid workspace file manifest", { key });
		return null;
	}
	const manifest = parsed.data;
	if (
		manifest.organizationId !== org ||
		manifest.workspaceId !== workspace ||
		manifest.resourceId !== resource
	)
		return null;
	return manifest;
}

/** Version bytes are published by a revision, without a second resource in Files. */
export async function readPublishedWorkspaceFile(
	env: Pick<CloudflareEnv, "SKILL_ARTIFACTS">,
	db: DbQueryClient,
	organizationId: string,
	workspaceId: string,
	resourceId: string,
) {
	const manifest = await readWorkspaceFileManifest(
		env,
		organizationId,
		workspaceId,
		resourceId,
	);
	if (!manifest) return null;
	const outputId = manifest.versionOfOutputId;
	const resource = await getOsWorkspaceResourceCopy(db, {
		organizationId,
		workspaceId,
		resourceId: outputId ?? resourceId,
	});
	if (
		!resource ||
		resource.status !== "active" ||
		resource.providerId !== "tedix" ||
		resource.resourceType !== "file"
	)
		return null;
	if (!outputId) return { manifest };
	const revision = await readOutputRevisionRow(db, {
		organizationId,
		workspaceId,
		revisionId: resourceId,
	});
	return revision?.outputId === outputId ? { manifest, revision } : null;
}

/** Complete a small, single-part file during its PUT. Retries cannot replace its bytes. */
export async function storeWorkspaceFilePart(
	env: Pick<CloudflareEnv, "SKILL_ARTIFACTS">,
	manifest: WorkspaceFileManifest,
	partNumber: number,
	bytes: Uint8Array<ArrayBuffer>,
) {
	const bucket = env.SKILL_ARTIFACTS;
	const key = workspaceFileKey(
		manifest.organizationId,
		manifest.workspaceId,
		manifest.resourceId,
	);
	if (manifest.uploadId)
		return bucket
			.resumeMultipartUpload(key, manifest.uploadId)
			.uploadPart(partNumber, bytes);
	if (partNumber !== 1 || bytes.length !== manifest.size) return null;
	const digest = await sha256Hex(bytes);
	const mimeType = validatedWorkspaceFileMime(manifest, bytes.subarray(0, 512));
	const object =
		(await bucket.put(key, bytes, {
			onlyIf: { etagDoesNotMatch: "*" },
			customMetadata: { digest },
			httpMetadata: { contentType: mimeType },
		})) ?? (await bucket.head(key));
	if (object?.customMetadata?.digest !== digest) return null;
	if (manifest.uploadedEtag !== object.etag)
		await bucket.put(
			`${key}.json`,
			JSON.stringify({
				...manifest,
				mimeType,
				mimeValidated: true,
				uploadedEtag: object.etag,
			}),
		);
	return { partNumber, etag: object.etag };
}

const PDF_CONVERSION_TIMEOUT_MS = 20_000;

/** Turns PDF bytes into the converter's markdown; throws when it cannot. */
export type PdfToMarkdown = (
	bytes: Uint8Array,
	name: string,
	signal?: AbortSignal,
) => Promise<string>;

/**
 * A converted PDF as lines of text with a "## Page N" line before each page.
 * Null when no page holds text, as with a scan: nothing here reads images.
 */
function pdfFileText(markdown: string, name: string): string | null {
	const { body } = splitConvertedPdf(markdown, name);
	const marks = [...body.matchAll(/^### Page (\d+)[ \t]*$/gm)];
	const pages = marks.length
		? marks.map((mark, index) => ({
				page: mark[1]!,
				text: body
					.slice(mark.index + mark[0].length, marks[index + 1]?.index)
					.trim(),
			}))
		: [{ page: "", text: body.trim() }];
	if (pages.every((page) => !page.text)) return null;
	const lines: string[] = [];
	for (const page of pages) {
		if (page.page) lines.push(`## Page ${page.page}`, "");
		lines.push(
			...(page.text || "(This page has no readable text.)").split("\n"),
			"",
		);
	}
	return boundedFileText(lines);
}

/**
 * Produce Office previews and retain converted text. The workspace agent
 * reads plain text and delimited tables from their original uploads.
 */
export async function readWorkspaceFileContent(
	env: Pick<CloudflareEnv, "SKILL_ARTIFACTS">,
	key: string,
	file: { filename: string; mimeType: string; size: number },
	pdfToMarkdown?: PdfToMarkdown,
): Promise<{ blocks: OsDocumentBlock[]; text: WorkspaceFileText | null }> {
	const format = workspaceFileTextFormat(file.filename, file.mimeType);
	if (format === "text") return { blocks: [], text: null };
	const none = (status: WorkspaceFileText["status"]) => ({
		blocks: [],
		text: format === "csv" ? null : { status, text: "" },
	});
	if (!format) return none("unsupported");
	if (file.size > WORKSPACE_FILE_EXTRACT_MAX_BYTES) return none("too_large");
	try {
		const object = await env.SKILL_ARTIFACTS.get(key);
		if (!object || object.size !== file.size) return none("failed");
		const bytes = new Uint8Array(await object.arrayBuffer());
		if (format !== "pdf") {
			const content = await readOfficeFile(bytes, format);
			const blocks = officeExtractBlocks(content);
			if (format === "csv") return { blocks, text: null };
			return {
				blocks,
				text: { status: "text", text: officeFileText(content) },
			};
		}
		if (!pdfToMarkdown) return none("failed");
		const signal = AbortSignal.timeout(PDF_CONVERSION_TIMEOUT_MS);
		const conversion = pdfToMarkdown(bytes, file.filename, signal);
		// The Workers AI binding has no signal option, so also bound our wait.
		const { promise: deadline, reject } = Promise.withResolvers<never>();
		const onTimeout = () => reject(signal.reason);
		signal.addEventListener("abort", onTimeout, { once: true });
		const markdown = await Promise.race([conversion, deadline]).finally(() =>
			signal.removeEventListener("abort", onTimeout),
		);
		const text = pdfFileText(markdown, file.filename);
		return text === null
			? none("no_text")
			: { blocks: [], text: { status: "text", text } };
	} catch (error) {
		if (
			error instanceof DataResidencyError ||
			error instanceof DocumentConversionRefusal
		)
			return none("not_allowed");
		console.warn("Workspace file text could not be read", {
			format,
			error: error instanceof Error ? error.message : String(error),
		});
		return none("failed");
	}
}

/**
 * Keep a file's whole text where the workspace's agent reads it in parts.
 * Losing it costs only that later reading, so a failed write is not an error.
 */
export async function storeWorkspaceFileText(
	env: Pick<CloudflareEnv, "R2_BUCKET">,
	file: { organizationId: string; workspaceId: string; resourceId: string },
	text: WorkspaceFileText,
	chatOnly?: true,
) {
	try {
		await env.R2_BUCKET.put(
			workspaceFileTextKey(
				file.organizationId,
				file.workspaceId,
				file.resourceId,
				chatOnly,
			),
			JSON.stringify(text),
		);
	} catch (error) {
		console.warn("Workspace file text could not be kept", {
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

/**
 * Stream one stored workspace file, honouring a single HTTP byte range so a
 * video can seek. The caller has already authorized the read; `size` is the
 * manifest's, so a replaced or missing object answers 404.
 */
export async function streamWorkspaceFile(
	request: Request,
	env: Pick<CloudflareEnv, "SKILL_ARTIFACTS">,
	file: { key: string; size: number; mimeType: string; filename: string },
): Promise<Response> {
	// Right-sized display rendition when the Images binding is enabled and a
	// preset width was requested; anything else falls through to the original.
	const url = new URL(request.url);
	if (!url.searchParams.get("download") && !request.headers.get("Range")) {
		const { serveWorkspaceFileRendition } = await import("./image-renditions");
		const rendition = await serveWorkspaceFileRendition(
			request,
			env,
			env.SKILL_ARTIFACTS,
			file,
		);
		if (rendition) return rendition;
	}
	let range: { offset: number; length: number } | undefined;
	const rawRange = request.headers.get("Range");
	if (rawRange) {
		const match = /^bytes=(\d*)-(\d*)$/.exec(rawRange);
		if (!match || (!match[1] && !match[2])) return rangeError(file.size);
		const start = match[1]
			? Number(match[1])
			: Math.max(0, file.size - Number(match[2]));
		const end = match[1]
			? match[2]
				? Math.min(Number(match[2]), file.size - 1)
				: file.size - 1
			: file.size - 1;
		if (
			!Number.isSafeInteger(start) ||
			!Number.isSafeInteger(end) ||
			start < 0 ||
			end < start ||
			start >= file.size
		)
			return rangeError(file.size);
		range = { offset: start, length: end - start + 1 };
	}
	const object =
		request.method === "HEAD"
			? await env.SKILL_ARTIFACTS.head(file.key)
			: await env.SKILL_ARTIFACTS.get(file.key, range ? { range } : undefined);
	if (!object || object.size !== file.size)
		return new Response("Not found", { status: 404 });
	const inline = workspaceFileInlineMime(file.mimeType);
	const headers = new Headers({
		"Content-Type": inline ?? "application/octet-stream",
		"Content-Length": String(range?.length ?? file.size),
		"Content-Disposition": `${inline && !url.searchParams.has("download") ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
		"Accept-Ranges": "bytes",
		"Cache-Control": "private, no-store",
		"X-Content-Type-Options": "nosniff",
		"Content-Security-Policy": "sandbox; default-src 'none'",
	});
	if (range)
		headers.set(
			"Content-Range",
			`bytes ${range.offset}-${range.offset + range.length - 1}/${file.size}`,
		);
	return new Response("body" in object ? (object as R2ObjectBody).body : null, {
		status: range ? 206 : 200,
		headers,
	});
}

function rangeError(size: number) {
	return new Response(null, {
		status: 416,
		headers: {
			"Content-Range": `bytes */${size}`,
			"Cache-Control": "private, no-store",
		},
	});
}
