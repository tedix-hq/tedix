/**
 * Apart from the other file schemas: the start of every OS page checks a
 * folder path, and must not carry the document schemas and their parser.
 */
import * as z from "zod";
import { OS_OUTPUT_FOLDER_PATH_MAX_LENGTH } from "../utils/os-output-limits";

/**
 * A slash-separated folder path inside a workspace's file list. Folders exist
 * only through the files placed in them; an empty folder has no record.
 */
export const OsOutputFolderPathSchema = z
	.string()
	.min(1)
	.max(OS_OUTPUT_FOLDER_PATH_MAX_LENGTH)
	.refine(
		(path) =>
			path
				.split("/")
				.every(
					(segment) =>
						segment.length > 0 &&
						segment === segment.trim() &&
						segment !== "." &&
						segment !== ".." &&
						!/[\u0000-\u001f]/.test(segment),
				),
		"Folder paths must use non-empty names without surrounding whitespace, dot segments, or control characters",
	);
