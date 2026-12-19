import {
	OsAppDraftContentSchema,
	type OsAppDraftContent,
} from "@tedix/api-contract/schemas/os-blueprint-export-upgrade";
import { and, asc, eq, gte, lte } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { type OsCollaborationProposalRow } from "../../schema/os-collaboration-proposals";
import {
	osGadgetRevisions as d1OsGadgetRevisions,
	osGadgetCode as d1OsGadgetCode,
	osGadgetCodeBlobs as d1OsGadgetCodeBlobs,
} from "../../schema/os-gadgets";
import { normalizeStoredJsonText } from "../../utils/json";
import { getOsGadgetRevision } from "./gadget-revisions";

export type StaleProposalResult = { reason: "stale_base" };
export type RebasedAppProposal = Pick<
	OsCollaborationProposalRow,
	"content" | "baseRevisionId" | "baseRevision"
>;

/** Compare every intervening revision, including changes later reverted. */
export async function rebaseStaleAppProposal(
	db: DbQueryClient,
	proposal: OsCollaborationProposalRow,
	currentRevisionId: string,
): Promise<
	RebasedAppProposal | (StaleProposalResult & { conflictingPaths?: string[] })
> {
	const osGadgetRevisions = coreTable(db, d1OsGadgetRevisions);
	const osGadgetCode = coreTable(db, d1OsGadgetCode);
	const osGadgetCodeBlobs = coreTable(db, d1OsGadgetCodeBlobs);
	const stale = { reason: "stale_base" } as const;
	const current = await getOsGadgetRevision(db, {
		organizationId: proposal.organizationId,
		revisionId: currentRevisionId,
	});
	const draft = OsAppDraftContentSchema.safeParse(JSON.parse(proposal.content));
	if (!current || current.gadgetId !== proposal.documentId || !draft.success)
		return stale;
	const history = await db
		.select({
			id: osGadgetRevisions.id,
			revision: osGadgetRevisions.revision,
			manifest: osGadgetRevisions.manifest,
			files: osGadgetCodeBlobs.files,
		})
		.from(osGadgetRevisions)
		.leftJoin(
			osGadgetCode,
			and(
				eq(osGadgetCode.revisionId, osGadgetRevisions.id),
				eq(osGadgetCode.organizationId, osGadgetRevisions.organizationId),
			),
		)
		.leftJoin(
			osGadgetCodeBlobs,
			and(
				eq(osGadgetCodeBlobs.organizationId, osGadgetCode.organizationId),
				eq(osGadgetCodeBlobs.sha256, osGadgetCode.filesSha256),
			),
		)
		.where(
			and(
				eq(osGadgetRevisions.organizationId, proposal.organizationId),
				eq(osGadgetRevisions.gadgetId, proposal.documentId),
				gte(osGadgetRevisions.revision, proposal.baseRevision),
				lte(osGadgetRevisions.revision, current.revision),
			),
		)
		.orderBy(asc(osGadgetRevisions.revision));
	if (
		history[0]?.id !== proposal.baseRevisionId ||
		history.at(-1)?.id !== current.id ||
		history.length !== current.revision - proposal.baseRevision + 1
	)
		return stale;
	const contents: OsAppDraftContent[] = [];
	for (const revision of history) {
		if (revision.files === null) return stale;
		const snapshot = OsAppDraftContentSchema.safeParse({
			manifest: JSON.parse(revision.manifest),
			files: JSON.parse(revision.files),
		});
		if (!snapshot.success) return stale;
		contents.push(snapshot.data);
	}
	const base = contents[0]!;
	const latest = contents.at(-1)!;
	const changedFiles = (before: OsAppDraftContent, after: OsAppDraftContent) =>
		[
			...new Set([...Object.keys(before.files), ...Object.keys(after.files)]),
		].filter((name) => before.files[name] !== after.files[name]);
	const proposedFiles = changedFiles(base, draft.data);
	const mainlineFiles = new Set<string>();
	let mainlineManifestChanged = false;
	const manifestText = (content: OsAppDraftContent) =>
		normalizeStoredJsonText(JSON.stringify(content.manifest));
	for (let index = 1; index < contents.length; index++) {
		const before = contents[index - 1]!;
		const after = contents[index]!;
		for (const name of changedFiles(before, after)) mainlineFiles.add(name);
		mainlineManifestChanged ||= manifestText(before) !== manifestText(after);
	}
	const proposedManifestChanged =
		manifestText(base) !== manifestText(draft.data);
	const conflictingPaths = proposedFiles.filter((name) =>
		mainlineFiles.has(name),
	);
	if (proposedManifestChanged && mainlineManifestChanged)
		conflictingPaths.push("manifest.json");
	if (conflictingPaths.length)
		return { ...stale, conflictingPaths: conflictingPaths.sort() };
	const files = { ...latest.files };
	for (const name of proposedFiles) {
		if (Object.hasOwn(draft.data.files, name))
			files[name] = draft.data.files[name]!;
		else delete files[name];
	}
	const rebased = OsAppDraftContentSchema.safeParse({
		...draft.data,
		conflictingPaths: undefined,
		manifest: proposedManifestChanged ? draft.data.manifest : latest.manifest,
		files,
	});
	if (!rebased.success) return stale;
	return {
		baseRevisionId: current.id,
		baseRevision: current.revision,
		content: JSON.stringify(rebased.data),
	};
}
