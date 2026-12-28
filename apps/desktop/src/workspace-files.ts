import { open } from "node:fs/promises";
import type { WorkspaceFileSource } from "@tedix/api-contract/schemas/workspace-files";
import type { Session } from "electron";
import { osCall, OsCallError } from "./os-call";

/** The workspace a file goes to, reached as the person signed in to Tedix. */
export type WorkspaceFiles = {
	session: Session;
	origin: string;
	workspaceId: string;
};
type Upload = {
	resourceId: string;
	partSize: number;
	parts: { partNumber: number; url: string; size: number }[];
};

/** Adds a file to a workspace's Files. Returns the id it has there. */
export async function saveInWorkspaceFiles(
	{ session, origin, workspaceId }: WorkspaceFiles,
	file: {
		path: string;
		name: string;
		mimeType: string;
		source?: WorkspaceFileSource;
	},
	signal: AbortSignal,
): Promise<string> {
	const content = await open(file.path, "r");
	try {
		const { size } = await content.stat();
		const upload = await osCall<Upload>(
			session,
			origin,
			"osWorkspaces/resources/requestFileUpload",
			{
				workspaceId,
				filename: file.name,
				mimeType: file.mimeType,
				size,
				source: file.source,
			},
		);
		const parts: { partNumber: number; etag: string }[] = [];
		for (const { partNumber, url, size: length } of upload.parts) {
			const body = Buffer.alloc(length);
			await content.read(body, 0, length, (partNumber - 1) * upload.partSize);
			// The signed address goes through the page's own site, as its uploads do.
			const { pathname, search } = new URL(url);
			const path = pathname.startsWith("/api/") ? pathname : `/api${pathname}`;
			const response = await session.fetch(`${origin}${path}${search}`, {
				method: "PUT",
				body,
				credentials: "omit",
				headers: { "Content-Type": "application/octet-stream" },
				redirect: "error",
				signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
			});
			if (!response.ok)
				throw new OsCallError(
					String(response.status),
					`Tedix answered ${response.status}`,
				);
			parts.push((await response.json()) as (typeof parts)[number]);
		}
		signal.throwIfAborted();
		const confirm = () =>
			osCall<{ outputId?: string }>(
				session,
				origin,
				"osWorkspaces/resources/confirmFileUpload",
				{ workspaceId, resourceId: upload.resourceId, parts, document: true },
			);
		// Confirming again returns the file already saved.
		const { outputId } = await confirm().catch(async (error) => {
			if (
				error instanceof OsCallError &&
				!["503", "SERVICE_UNAVAILABLE"].includes(error.code)
			)
				throw error;
			await new Promise((resolve) => setTimeout(resolve, 2000));
			return confirm();
		});
		return outputId ?? upload.resourceId;
	} finally {
		await content.close();
	}
}
