import type { OsOutputKind } from "@tedix/api-contract/schemas/os-output-content";
import type { DbClient } from "@tedix/db/client";
import {
	getOsWorkspace,
	isOsWorkspaceVisibleTo,
	type OsWorkspaceViewer,
} from "@tedix/db/queries/os-workspaces/workspaces";
import { listWorkspaceOutputLibrary } from "@tedix/db/queries/workspace-feed/read";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { parseDerivedAccessEnvelope } from "../../../services/os-derived-resource-access";
import { readFullOutputRevision } from "../../../services/workspace-output-revisions";
import { getOsOutput } from "../../../services/workspace-output-storage-reads";

const UUID_RE =
	/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const TITLED_RE = /\btitled "([^"\n]{1,200})"/;
const SHEET_RE = /\b(?:spread)?sheets?\b/i;
/** Ends with the sheet a title belongs to: "sheet", "sheet in the Ops workspace". */
const SHEET_ITEM_RE =
	/\b(?:spread)?sheets?(?:\s+(?:file|output))?(?:\s+(?:in|on|from|under|inside|of)(?:\s+(?!(?:and|then|to|into|an?|docs?|documents?|decks?|slides?|presentations?)\b)[^\s.,:;"]+){1,6}|\s+(?:that|which)\s+is|,)?\s*$/i;
/** Ends with a word that does not say what kind of item the title belongs to. */
const UNNAMED_ITEM_RE = /(?:^|\b(?:the|one|file|output|it|is|it['’]s))\s*$/i;
/** Ends with a creation verb, or "new", that governs the item after it. */
const NEW_ITEM_RE =
	/\b(?:create|make|generate|draft|build|start|write|prepare|add|new)\s+(?:(?!(?:to|in|into|on|onto|of|from|at|under|inside|the|this|that|these|those|my|our|your|its|existing)\b)[^\s.,:;"]+\s+){0,5}$/i;
const MAX_EDIT_TARGET_CHARS = 12_000;
/** Sheets offered when several share the named title. */
const MAX_TITLE_MATCHES = 10;

/** A sheet the person may see whose title is the one they named. */
export interface EditTargetMatch {
	outputId: string;
	workspaceName: string | null;
	updatedAt: string;
}

/** What the output named in an edit request turned out to be. */
export type EditTarget =
	/** No output is named, or none this person may see. */
	| { status: "none" }
	| {
			status: "found";
			outputId: string;
			kind: OsOutputKind;
			title: string;
			/** The current saved body as planner input. */
			body: string;
	  }
	| {
			status: "ambiguous";
			title: string;
			matches: EditTargetMatch[];
			/** The title is an existing sheet's, not a new or another kind of item's. */
			namesSheet: boolean;
	  }
	/** An output may be named, but it could not be looked up or read. */
	| { status: "unreadable" };

/**
 * The output an edit refers to: the first id named in the request or the
 * route's rationale. Without its current body the planner
 * cannot address existing blocks, rows or slides ("add a totals row", "make
 * slide 2 two columns") and either declines or rewrites the whole output, so
 * a failed read is reported as `unreadable`, never as `none`.
 * Protected revisions (derived from access-checked sources) are never read here.
 */
export async function readEditTargetOutput(
	input: EditTargetInput,
): Promise<EditTarget> {
	try {
		return await findEditTarget(input);
	} catch (error) {
		console.warn("[kernel.writeProposal] edit target read failed", {
			exception: safeExceptionTopology(error),
		});
		return { status: "unreadable" };
	}
}

interface EditTargetInput {
	db: DbClient;
	organizationId: string;
	/** The member the turn acts for; outputs in others' private workspaces are skipped. */
	viewer: OsWorkspaceViewer;
	texts: Array<string | null | undefined>;
}

async function findEditTarget(input: EditTargetInput): Promise<EditTarget> {
	const { db, organizationId, viewer } = input;
	const ids = input.texts
		.flatMap((text) => text?.match(UUID_RE) ?? [])
		.map((id) => id.toLowerCase())
		.filter((id, index, all) => all.indexOf(id) === index)
		.slice(0, 3);
	// A follow-up can name its sheet only by title ("titled "Social cards …"");
	// resolve that against active sheets the member can see.
	if (ids.length === 0) {
		const title = input.texts
			.map((text) => text?.match(TITLED_RE)?.[1]?.trim())
			.find(Boolean);
		if (title) {
			const sheets = await listWorkspaceOutputLibrary(
				db,
				{ organizationId, viewer },
				{ kind: "sheet", status: "active", title, limit: MAX_TITLE_MATCHES },
			);
			if (sheets.length > 1)
				return {
					status: "ambiguous",
					title,
					matches: sheets.map(({ index, workspace }) => ({
						outputId: index.outputId,
						workspaceName: workspace?.name ?? null,
						updatedAt: index.updatedAt,
					})),
					namesSheet: titlesExistingSheet(input.texts),
				};
			if (sheets[0]) ids.push(sheets[0].index.outputId);
		}
	}
	for (const outputId of ids) {
		const output = await getOsOutput(db, { organizationId, outputId });
		if (!output || output.status !== "active") continue;
		if (output.workspaceId) {
			const workspace = await getOsWorkspace(db, {
				organizationId,
				workspaceId: output.workspaceId,
			});
			if (workspace && !isOsWorkspaceVisibleTo(workspace, viewer)) continue;
		}
		const revision = output.currentRevisionId
			? await readFullOutputRevision(db, {
					organizationId,
					// The shared index can lag a save; the workspace has the revision.
					workspaceId: output.workspaceId ?? undefined,
					revisionId: output.currentRevisionId,
				})
			: undefined;
		if (!revision || revision.outputId !== output.id)
			return { status: "unreadable" };
		const envelope = parseDerivedAccessEnvelope(revision.accessEnvelope);
		if (!envelope || envelope.sources.length > 0) return { status: "none" };
		return {
			status: "found",
			outputId: output.id,
			kind: output.kind,
			title: output.title,
			body: JSON.stringify({
				outputId: output.id,
				kind: output.kind,
				title: output.title,
				revision: revision.revision,
				truncated: revision.content.length > MAX_EDIT_TARGET_CHARS,
				content: revision.content.slice(0, MAX_EDIT_TARGET_CHARS),
			}),
		};
	}
	return { status: "none" };
}

/**
 * Whether the texts call the titled item a sheet that already exists. "Add a
 * row to the sheet titled X" does. "Create a sheet titled X" names a new one,
 * and "update the task titled X from the sheet" names something else.
 */
function titlesExistingSheet(texts: EditTargetInput["texts"]): boolean {
	const mentionsSheet = texts.some((text) =>
		SHEET_RE.test(text?.replace(TITLED_RE, "") ?? ""),
	);
	if (!mentionsSheet) return false;
	let existing = false;
	for (const text of texts) {
		const titled = text ? TITLED_RE.exec(text) : null;
		if (!text || !titled) continue;
		const before = text.slice(0, titled.index);
		const item = SHEET_ITEM_RE.exec(before) ?? UNNAMED_ITEM_RE.exec(before);
		if (!item) continue;
		if (NEW_ITEM_RE.test(before.slice(0, item.index))) return false;
		existing = true;
	}
	return existing;
}

/** A1 notation is one-based; Tedix sheet range arguments index data from zero. */
export function normalizeOsSheetCellAddress(
	content: string,
	toolName: string,
	args: Record<string, unknown>,
): Record<string, unknown> {
	if (
		toolName !== "os.set_os_sheet_range" ||
		!Array.isArray(args.cells) ||
		args.cells.length !== 1 ||
		!Array.isArray(args.cells[0]) ||
		args.cells[0].length !== 1
	)
		return args;
	const match =
		/^(?:please\s+)?(?:update|set|change)\s+(?:the\s+)?cell\s+([a-z]{1,3})([1-9]\d*)\s+(?:to\b|=)/i.exec(
			content.trim(),
		);
	if (!match?.[1] || !match[2]) return args;
	const references = content
		.replace(UUID_RE, "")
		.replace(/"[^"]*"|“[^”]*”/g, "")
		.match(/\b[a-z]{1,3}[1-9]\d*\b/gi);
	if (references?.length !== 1) return args;
	let column = 0;
	for (const letter of match[1].toUpperCase())
		column = column * 26 + letter.charCodeAt(0) - 64;
	return { ...args, startRow: Number(match[2]) - 1, startColumn: column - 1 };
}
