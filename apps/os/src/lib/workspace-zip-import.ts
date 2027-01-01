import { BlobReader, ZipReader } from "@zip.js/zip.js";
import { getMimeType } from "@zip.js/zip.js/mime-types";
import { OsOutputFolderPathSchema } from "@tedix/api-contract/schemas/os-output-folder";
import {
	WORKSPACE_FILE_MAX_BYTES,
	WorkspaceFileMetadataSchema,
} from "@tedix/api-contract/schemas/workspace-files";
import { googleShortcutProblem } from "./cloud-shortcut-file";
import { isFolderSystemFile, type FolderFile } from "./folder-files";

const MAX_FILES = 100;
const MAX_ENTRIES = 1_000;
const SIZE_LIMIT = "This import can unpack up to 200 MiB.";

class ZipImportLimit extends Error {}

export type WorkspaceZipImport = {
	files: FolderFile[];
	skipped: { path: string; reason: string }[];
};

export async function readWorkspaceZip(
	archive: File,
	signal?: AbortSignal,
): Promise<WorkspaceZipImport> {
	if (archive.size > WORKSPACE_FILE_MAX_BYTES)
		throw new ZipImportLimit("Choose a ZIP up to 200 MiB.");
	const zip = new ZipReader(new BlobReader(archive), {
		// Report bad paths as skipped entries instead of failing the listing.
		filenameValidation: "tolerant",
		checkCrc32: true,
		useWebWorkers: false,
		signal,
	});
	const files: FolderFile[] = [];
	const skipped: WorkspaceZipImport["skipped"] = [];
	const seen = new Set<string>();
	const directories = new Set<string>();
	const populated = new Set<string>();
	let count = 0;
	let remaining = WORKSPACE_FILE_MAX_BYTES;
	try {
		for await (const entry of zip.getEntriesGenerator()) {
			if (++count > MAX_ENTRIES)
				throw new ZipImportLimit(
					"This ZIP has more than 1,000 entries. Split it into smaller ZIP files.",
				);
			signal?.throwIfAborted();
			const path = entry.filename;
			const skip = (reason: string) =>
				skipped.push({
					path: path.length > 512 ? `${path.slice(0, 512)}…` : path,
					reason,
				});
			const parts = (entry.directory ? path.replace(/\/$/, "") : path)
				.normalize("NFC")
				.split("/");
			if (
				/^[a-z]:/i.test(path) ||
				/[\\\p{Cc}]/u.test(path) ||
				parts.some(
					(part) => !part || /^\.+$/.test(part) || part !== part.trim(),
				)
			) {
				skip("Unsafe path.");
				continue;
			}
			if (entry.symlink) {
				skip("Symbolic link.");
				continue;
			}
			const name = parts.pop()!;
			const folderPath = parts.join("/");
			const normalizedPath = parts.length ? `${folderPath}/${name}` : name;
			if (
				isFolderSystemFile(name, parts) ||
				(parts[0] ?? name) === "__MACOSX"
			) {
				skip("Hidden or system file.");
				continue;
			}
			if (
				(folderPath &&
					!OsOutputFolderPathSchema.safeParse(folderPath).success) ||
				(entry.directory &&
					!OsOutputFolderPathSchema.safeParse(normalizedPath).success)
			) {
				skip("The folder path is too long.");
				continue;
			}
			if (entry.directory) {
				directories.add(normalizedPath);
				continue;
			}
			// An explicit directory marker need not be uploaded when it has files.
			let parent = folderPath;
			while (parent && !populated.has(parent)) {
				populated.add(parent);
				parent = parent.slice(0, Math.max(0, parent.lastIndexOf("/")));
			}
			const shortcut = googleShortcutProblem(name);
			if (shortcut) skip(shortcut);
			else if (
				WorkspaceFileMetadataSchema.shape.filename.safeParse(name).data !== name
			)
				skip("The file name is too long.");
			else if (seen.has(normalizedPath)) skip("Duplicate path.");
			else if (entry.encrypted) skip("Password protected.");
			else if (entry.uncompressedSize === 0) skip("Empty file.");
			else if (files.length === MAX_FILES)
				skip("This import can upload up to 100 files.");
			else if (entry.uncompressedSize > remaining) skip(SIZE_LIMIT);
			else {
				const chunks: BlobPart[] = [];
				try {
					await entry.getData(
						new WritableStream<Uint8Array<ArrayBuffer>>({
							write(bytes) {
								remaining -= bytes.byteLength;
								if (remaining < 0) throw new Error(SIZE_LIMIT);
								chunks.push(bytes);
							},
						}),
						{ signal },
					);
					files.push({
						file: new File(chunks, name, { type: getMimeType(name) }),
						folderPath: folderPath || undefined,
					});
					seen.add(normalizedPath);
				} catch {
					signal?.throwIfAborted();
					skip(remaining < 0 ? SIZE_LIMIT : "Could not unpack this file.");
				}
			}
		}
		for (const path of directories) {
			if (!populated.has(path))
				skipped.push({ path, reason: "Folder has no files to import." });
		}
		return { files, skipped };
	} catch (error) {
		signal?.throwIfAborted();
		if (error instanceof ZipImportLimit) throw error;
		throw new Error("This ZIP could not be read. Choose another ZIP file.");
	} finally {
		await zip.close();
	}
}
