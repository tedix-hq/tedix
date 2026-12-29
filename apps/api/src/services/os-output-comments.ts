import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import {
	findPassage,
	passageAt,
	passageTextOf,
} from "@tedix/api-contract/utils/text-passage";
import {
	listOutputCommentAnchors,
	moveOutputCommentAnchors,
} from "@tedix/db/queries/output-comments";
import type { DbQueryClient } from "@tedix/db/query-client";
import { notifyOutputComments } from "@tedix/workspace-feed/output-revision-notice";
import { env } from "cloudflare:workers";
import { safeExceptionTopology } from "../lib/safe-log-metadata";

/** Tells open windows of the file that its comments changed. */
export function announceOutputComments(
	db: DbQueryClient,
	output: { id: string; organizationId: string; workspaceId: string | null },
	waitUntil?: (promise: Promise<unknown>) => void,
): void {
	const sent = notifyOutputComments(
		{
			db,
			rooms: env.APP_DRAFT_ROOM,
			development: env.ENVIRONMENT === "development",
		},
		output,
		{ outputId: output.id },
	);
	waitUntil?.(sent);
}

/**
 * Keeps each comment with its passage after a save, whoever made it: a person,
 * an agent, or someone restoring an earlier version. A comment whose passage
 * is gone keeps the last text and finds it again if it comes back.
 */
export async function followCommentedPassages(
	db: DbQueryClient,
	saved: { organizationId: string; outputId: string; revision: number },
	content: OsOutputContent,
): Promise<void> {
	if (content.kind !== "document") return;
	try {
		const rows = await listOutputCommentAnchors(db, saved);
		if (!rows.length) return;
		const text = passageTextOf(content.richText);
		await moveOutputCommentAnchors(
			db,
			saved,
			rows.map(({ id, anchor }) => {
				const range = anchor && findPassage(text, anchor.passage);
				return range
					? {
							id,
							anchor: {
								kind: "text" as const,
								passage: passageAt(text, range.from, range.to),
							},
							present: true,
						}
					: { id, anchor, present: false };
			}),
		);
	} catch (error) {
		// The file is saved; the next save matches the passages again.
		console.warn("os_output_comments_not_followed", {
			outputId: saved.outputId,
			exception: safeExceptionTopology(error),
		});
	}
}
