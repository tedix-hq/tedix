import { workspaceFileTextFormat } from "@tedix/api-contract/utils/workspace-file-text";
import {
	clearUploadText,
	indexCurrentOutputBody,
	listUploadsWithoutText,
} from "@tedix/db/queries/workspace-feed/output-body-search";
import type { DbQueryClient } from "@tedix/db/query-client";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { readWorkspaceFileManifest } from "../lib/workspace-file-manifest";
import { readSearchText, searchableFileText } from "./os-workspace-file-text";

/** What undo needs. It names a file and a hash, never the file's text. */
export interface UploadTextWrite {
	organizationId: string;
	workspaceId: string;
	outputId: string;
	id: string;
	textSha256: string;
}

/**
 * Makes one page of an organization's older uploads findable by their text.
 * Nothing starts this: running it on stored files is a separate decision.
 * PDFs are left out because reading them is a paid conversion.
 */
export async function indexOlderUploads(
	env: CloudflareEnv,
	db: DbQueryClient,
	page: { organizationId: string; after: number; limit: number },
	/** Must be durable when it resolves: it runs before each write. */
	record: (write: UploadTextWrite) => Promise<void>,
) {
	const rows = await listUploadsWithoutText(db, page);
	let indexed = 0;
	let pdf = 0;
	let withoutText = 0;
	for (const { sequence: _, ...row } of rows) {
		const { organizationId, workspaceId, outputId } = row;
		const file = await readWorkspaceFileManifest(
			env,
			organizationId,
			workspaceId,
			outputId,
		);
		if (
			file &&
			workspaceFileTextFormat(file.filename, file.mimeType) === "pdf"
		) {
			pdf++;
			continue;
		}
		const read = file && (await readSearchText(env, file, { keep: false }));
		const text = read ? searchableFileText(read) : "";
		if (!text) {
			withoutText++;
			continue;
		}
		await record({ ...row, textSha256: await sha256Hex(text) });
		// The write checks version, workspace, status and emptiness again.
		if (
			await indexCurrentOutputBody(db, row, text, workspaceId, {
				activeOnly: true,
			})
		)
			indexed++;
	}
	return {
		scanned: rows.length,
		indexed,
		pdf,
		withoutText,
		nextAfter: rows.at(-1)?.sequence ?? null,
	};
}

/** Newer text, a newer version or a moved file stays as it is. */
export async function undoOlderUploads(
	db: DbQueryClient,
	writes: readonly UploadTextWrite[],
) {
	let cleared = 0;
	for (const write of writes) if (await clearUploadText(db, write)) cleared++;
	return { cleared, kept: writes.length - cleared };
}
