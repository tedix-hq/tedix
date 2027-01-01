import type {
	OsOutput,
	OsOutputContent,
	OsOutputKind,
	OsOutputRevision,
} from "@tedix/api-contract/schemas/os-output-content";
import { visitOutputImageSources } from "@tedix/api-contract/utils/os-output-assets";
import type { ZipEntry } from "../../../api/src/lib/ooxml/zip";
import { revisionConflict, RpcError } from "./core";
import { readLocalFile } from "./files";
import { findOutput, findWorkspace } from "./lookups";
import type { outputDownloadRenderers } from "./output-download-renderers";
import { localOutputAssets, state } from "./state";

type Renderers = typeof outputDownloadRenderers;
let loadRenderers: () => Promise<Renderers>;

export function configureLocalOutputDownloads(load: () => Promise<Renderers>) {
	loadRenderers = load;
}

const officeFormats = {
	document: "docx",
	sheet: "xlsx",
	presentation: "pptx",
} as const;
const officeTypes = {
	docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};
const downloadCacheLimit = 40 * 1024 * 1024;
const encoder = new TextEncoder();
const notesName = "Files not included.txt";

type Download = {
	bytes: Uint8Array;
	filename: string;
	contentType: string;
	omissions?: number;
};
const downloads = new Map<string, Download>();
let storedBytes = 0;

export function resetLocalOutputDownloads() {
	downloads.clear();
	storedBytes = 0;
}

function storeDownload(download: Download, path: string, origin: string) {
	const size = download.bytes.byteLength;
	if (size > downloadCacheLimit)
		throw new RpcError("BAD_REQUEST", "The sample download is too large.");
	while (storedBytes + size > downloadCacheLimit || downloads.size >= 100) {
		const [id, oldest] = downloads.entries().next().value!;
		storedBytes -= oldest.bytes.byteLength;
		downloads.delete(id);
	}
	const id = crypto.randomUUID();
	downloads.set(id, download);
	storedBytes += size;
	const url = new URL(path, origin);
	url.searchParams.set("sample", id);
	return url.toString();
}

export function readLocalOutputDownload(id: string | null, zip: boolean) {
	const download = id && downloads.get(id);
	return download && (download.omissions !== undefined) === zip
		? download
		: undefined;
}

function safeName(value: string) {
	const name = value
		.normalize("NFC")
		.replace(/[\p{Cc}\\/:*?"<>|]/gu, "_")
		.slice(0, 70)
		.toWellFormed()
		.trim()
		.replace(/[. ]+$/, "");
	return /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:[ .]|$)/i.test(name)
		? `_${name}`
		: name || "_";
}

function currentRevision(output: OsOutput) {
	const revision = state.outputRevisions.find(
		(row) => row.id === output.currentRevisionId && row.outputId === output.id,
	);
	if (!revision) throw new RpcError("NOT_FOUND", "Sample revision not found.");
	return revision;
}

function offlineContent<T extends OsOutputContent>(
	output: OsOutput,
	content: T,
) {
	const copy = structuredClone(content);
	visitOutputImageSources(copy, (source) =>
		source.startsWith("data:")
			? source
			: (localOutputAssets.get(`${output.id}:${source}`) ?? ""),
	);
	return copy;
}

async function officeDownload(
	buildOffice: Renderers["buildOsOutputOfficeExport"],
	format: keyof typeof officeTypes,
	output: OsOutput,
	revision: OsOutputRevision,
): Promise<Download> {
	return {
		bytes: await buildOffice(
			format,
			offlineContent(output, revision.content),
			output.title,
		),
		filename: `${safeName(output.title)}.${format}`,
		contentType: officeTypes[format],
	};
}

export async function exportLocalOutput(
	input: {
		outputId: string;
		format: string;
		expectedRevision?: number;
		expectedWorkspaceId?: string;
		sheetId?: string;
		revisionHeader?: boolean;
		includeComments?: boolean;
		includeSuggestions?: boolean;
	},
	origin: string,
) {
	const output = findOutput(input.outputId);
	const revision = currentRevision(output);
	const {
		OsOutputExportFormatSchema,
		OS_OUTPUT_EXPORT_FORMAT_KINDS,
		buildOsOutputOfficeExport,
		buildOsSheetCsv,
		renderOsDocumentMarkdown,
		readableDocument,
		renderOsOutputHtml,
	} = await loadRenderers();
	const parsed = OsOutputExportFormatSchema.safeParse(input.format);
	if (!parsed.success)
		throw new RpcError("BAD_REQUEST", "Unknown sample export format.");
	const format = parsed.data;
	const kinds: readonly OsOutputKind[] = OS_OUTPUT_EXPORT_FORMAT_KINDS[format];
	if (!kinds.includes(output.kind))
		throw new RpcError("BAD_REQUEST", "This format cannot export this file.");
	if (
		input.expectedWorkspaceId &&
		output.workspaceId !== input.expectedWorkspaceId
	)
		throw new RpcError(
			"CONFLICT",
			"This file moved. Reopen it before exporting.",
		);
	if (
		input.expectedRevision !== undefined &&
		revision.revision !== input.expectedRevision
	)
		throw revisionConflict(input.expectedRevision, revision.revision);
	if (format === "pdf" || format === "png")
		throw new RpcError(
			"BAD_REQUEST",
			"PDF and PNG rendering are unavailable in the local sample. Choose an Office or text format.",
		);
	const { content } = revision;
	const excludeSuggestions =
		format === "docx" && input.includeSuggestions === false;
	const stem = safeName(output.title);
	let download: Download;
	if (format === "docx" || format === "xlsx" || format === "pptx") {
		download = await officeDownload(
			buildOsOutputOfficeExport,
			format,
			output,
			excludeSuggestions && content.kind === "document"
				? { ...revision, content: { ...content, suggested: undefined } }
				: revision,
		);
	} else if (format === "csv" && content.kind === "sheet") {
		if (
			input.sheetId &&
			!content.workbook.sheets.some(
				(sheet) => sheet.id === input.sheetId && !sheet.hidden,
			)
		)
			throw new RpcError("BAD_REQUEST", "Sheet not found.");
		const { bytes, extension, contentType } = await buildOsSheetCsv(
			content,
			input.sheetId,
		);
		download = { bytes, filename: `${stem}.${extension}`, contentType };
	} else if (format === "markdown" && content.kind === "document") {
		download = {
			bytes: encoder.encode(
				renderOsDocumentMarkdown(
					offlineContent(output, readableDocument(content)),
				),
			),
			filename: `${stem}.md`,
			contentType: "text/markdown; charset=utf-8",
		};
	} else {
		const offline = offlineContent(
			output,
			content.kind === "document" ? readableDocument(content) : content,
		);
		download = {
			bytes: encoder.encode(
				renderOsOutputHtml(
					output,
					{ ...revision, content: offline },
					{},
					{
						revisionHeader: input.revisionHeader,
					},
				),
			),
			filename: `${stem}.html`,
			contentType: "text/html; charset=utf-8",
		};
	}
	const key = `os-exports/sample/${encodeURIComponent(download.filename)}`;
	return {
		key,
		format,
		revision: revision.revision,
		sizeBytes: download.bytes.byteLength,
		url: storeDownload(download, `/${key}`, origin),
		...(excludeSuggestions && { suggestionsExcluded: true as const }),
		...(input.includeComments && {
			commentCounts: { included: 0, skipped: 0 },
		}),
	};
}

async function zipFile(
	output: OsOutput,
	buildOffice: Renderers["buildOsOutputOfficeExport"],
): Promise<Pick<Download, "filename" | "bytes">> {
	const revision = currentRevision(output);
	const { content } = revision;
	if (content.kind === "document" && content.file) {
		const { workspaceId, resourceId } = content.file;
		const file = readLocalFile(workspaceId, resourceId);
		if (!file) throw new Error("Original sample file is unavailable.");
		const extension = /\.[a-z0-9]{1,16}$/i.exec(file.filename)?.[0] ?? "";
		const name = safeName(output.title);
		return {
			bytes: file.bytes,
			filename: name.toLowerCase().endsWith(extension.toLowerCase())
				? name
				: `${name}${extension}`,
		};
	}
	if (content.kind === "video") throw new Error("Sample video is unavailable.");
	return officeDownload(
		buildOffice,
		officeFormats[content.kind],
		output,
		revision,
	);
}

export async function downloadLocalOutputZip(input: unknown, origin: string) {
	const {
		OutputZipSelectionSchema,
		OS_OUTPUT_ZIP_FILE_LIMIT,
		OS_OUTPUT_ZIP_MIB_LIMIT,
		buildOsOutputOfficeExport,
		createZip,
	} = await loadRenderers();
	const parsed = OutputZipSelectionSchema.safeParse(input);
	if (!parsed.success)
		throw new RpcError("BAD_REQUEST", "Select files or a folder.");
	const { outputIds, workspaceId, folderPath } = parsed.data;
	if (workspaceId) findWorkspace(workspaceId);
	const ids = outputIds
		? [...new Set(outputIds)]
		: state.outputs
				.filter(
					(output) =>
						output.workspaceId === workspaceId &&
						output.status === "active" &&
						(output.folderPath === folderPath ||
							output.folderPath?.startsWith(`${folderPath}/`)),
				)
				.map((output) => output.id);
	if (!ids.length)
		throw new RpcError("NOT_FOUND", "No sample files in this folder.");
	if (ids.length > OS_OUTPUT_ZIP_FILE_LIMIT)
		throw new RpcError(
			"BAD_REQUEST",
			"Download a smaller folder or select fewer files.",
		);
	const entries: ZipEntry[] = [];
	const usedPaths = new Set([notesName.toLowerCase()]);
	const folders = new Map<string, string>();
	function uniquePath(path: string, extension = "") {
		let name = path + extension;
		for (let suffix = 2; usedPaths.has(name.toLowerCase()); suffix++)
			name = `${path} (${suffix})${extension}`;
		usedPaths.add(name.toLowerCase());
		return name;
	}
	function archiveFolder(path: OsOutput["folderPath"]) {
		let raw = "";
		let parent = "";
		for (const part of path?.split("/") ?? []) {
			raw += `/${part}`;
			parent = folders.get(raw) ?? `${uniquePath(parent + safeName(part))}/`;
			folders.set(raw, parent);
		}
		return parent;
	}
	const omissions: string[] = [];
	let remaining = OS_OUTPUT_ZIP_MIB_LIMIT * 1024 * 1024;
	for (const id of ids) {
		let label = id;
		try {
			const output = findOutput(id);
			if (workspaceId && output.workspaceId !== workspaceId)
				throw new Error("File is outside the selected workspace.");
			label = output.title;
			const { filename, bytes } = await zipFile(
				output,
				buildOsOutputOfficeExport,
			);
			if (bytes.byteLength > remaining) {
				omissions.push(`${JSON.stringify(label)}: exceeds the ZIP size limit.`);
				continue;
			}
			const dot = filename.lastIndexOf(".");
			const stem = dot > 0 ? filename.slice(0, dot) : filename;
			const extension = dot > 0 ? filename.slice(dot) : "";
			entries.push({
				name: uniquePath(archiveFolder(output.folderPath) + stem, extension),
				data: bytes,
			});
			remaining -= bytes.byteLength;
		} catch {
			omissions.push(
				`${JSON.stringify(label)}: original or Office export unavailable.`,
			);
		}
	}
	if (omissions.length)
		entries.push({
			name: notesName,
			data: encoder.encode(`${omissions.join("\n")}\n`),
		});
	const download = storeDownload(
		{
			bytes: await createZip(entries),
			filename: `${safeName(folderPath?.split("/").at(-1) ?? "Files")}.zip`,
			contentType: "application/zip",
			omissions: omissions.length,
		},
		"/os-output-zip",
		origin,
	);
	return { download };
}
