import type { OsOutputCommentAnchor } from "@tedix/api-contract/schemas/os-output-comments";
import {
	OsOutputContentSchema,
	type OsOutputContent,
} from "@tedix/api-contract/schemas/os-output-content";
import { followCells } from "@tedix/api-contract/utils/cell-place";
import { slidePlaceOf } from "@tedix/api-contract/utils/comment-place";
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
import { hydrateOutputRevision } from "./os-output-revision-body-store";
import { readOutputRevisionRow } from "./workspace-output-storage-reads";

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

type Anchor = { anchor: OsOutputCommentAnchor; present: boolean };

/**
 * Finds the places comments are about in `content`. `earlier` reads the
 * content an anchor was last matched with, which tells which row became which.
 */
async function placedIn(
	content: OsOutputContent,
	rows: (Anchor & { anchorRevision: number })[],
	earlier: (revision: number) => Promise<OsOutputContent | undefined>,
): Promise<Anchor[]> {
	const text =
		content.kind === "document" ? passageTextOf(content.richText) : "";
	const read = new Map<number, OsOutputContent | undefined>();
	if (content.kind === "sheet")
		for (const { anchorRevision } of rows)
			if (!read.has(anchorRevision))
				read.set(anchorRevision, await earlier(anchorRevision));
	return rows.map(({ anchor, present, anchorRevision }) => {
		const gone = { anchor, present: false };
		if (anchor.kind === "text" && content.kind === "document") {
			const range = findPassage(text, anchor.passage);
			return range
				? {
						anchor: {
							kind: "text",
							passage: passageAt(text, range.from, range.to),
						},
						present: true,
					}
				: gone;
		}
		if (anchor.kind === "cells" && content.kind === "sheet") {
			const before = read.get(anchorRevision);
			const cells = followCells(
				before?.kind === "sheet" ? before.workbook : undefined,
				content.workbook,
				present,
				anchor.cells,
			);
			return cells ? { anchor: { kind: "cells", cells }, present: true } : gone;
		}
		if (anchor.kind === "slide" && content.kind === "presentation") {
			const slide = slidePlaceOf(content.deck, anchor.slide);
			return slide ? { anchor: { kind: "slide", slide }, present: true } : gone;
		}
		return gone;
	});
}

/**
 * Keeps each comment with what it is about after a save, whoever made it: a
 * person, an agent, or someone restoring an earlier version. A comment whose
 * passage, cells or slide are gone keeps their last text and finds them again
 * if they come back.
 */
export async function followOutputComments(
	db: DbQueryClient,
	saved: { organizationId: string; outputId: string; revision: number },
	content: OsOutputContent,
): Promise<void> {
	try {
		const rows = (await listOutputCommentAnchors(db, saved)).flatMap((row) =>
			row.anchor ? [{ ...row, anchor: row.anchor }] : [],
		);
		if (!rows.length) return;
		const places = await placedIn(content, rows, (revision) =>
			readOutputContent(db, { ...saved, revision }),
		);
		await moveOutputCommentAnchors(
			db,
			saved,
			rows.map(({ id }, index) => ({ id, ...places[index]! })),
		);
	} catch (error) {
		// The file is saved; the next save matches the comments again.
		console.warn("os_output_comments_not_followed", {
			outputId: saved.outputId,
			exception: safeExceptionTopology(error),
		});
	}
}

/** One saved revision, by its number; undefined when it is no longer kept. */
export async function readOutputContent(
	db: DbQueryClient,
	params: { organizationId: string; outputId: string; revision: number },
): Promise<OsOutputContent | undefined> {
	const row = await readOutputRevisionRow(db, params);
	if (!row) return undefined;
	const { content } = await hydrateOutputRevision(row);
	return OsOutputContentSchema.parse(JSON.parse(content));
}
