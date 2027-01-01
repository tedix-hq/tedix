import { OsClientSharePlanSchema } from "@tedix/api-contract/schemas/os-share-links";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { OsShareLinkRow } from "@tedix/db/schema/os-shares";
import { listWorkspaceOutputSummaries } from "../services/workspace-output-storage-reads";
import {
	readOutputSources,
	shareableOutputRevision,
	type WorkspaceScope,
} from "./os-share-guest-access";
import { parseJson } from "./os-share-workspace-summary";

export function clientSharePlan(link: OsShareLinkRow) {
	if (
		link.resourceType !== "selection" ||
		link.access !== "invited" ||
		link.role !== "viewer" ||
		link.revisionMode !== "pinned"
	)
		return null;
	return (
		OsClientSharePlanSchema.safeParse(parseJson(link.pinnedSnapshot ?? ""))
			.data ?? null
	);
}

export async function listClientShareFiles(
	db: DbQueryClient,
	scope: WorkspaceScope,
	outputIds?: string[],
) {
	if (outputIds?.length === 0) return [];
	const files = await listWorkspaceOutputSummaries(db, scope, {
		status: "active",
		includeSources: true,
		outputIds,
		nativeOnly: true,
	});
	return files.flatMap(({ id, title, kind, revisionId, accessEnvelope }) =>
		revisionId && readOutputSources(accessEnvelope)?.length === 0
			? [{ id, title, kind, revisionId }]
			: [],
	);
}

/** A changed, archived or removed file must be reviewed again before sharing. */
export async function readClientShareFile(
	db: DbQueryClient,
	scope: WorkspaceScope,
	outputId: string,
	revisionId: string,
) {
	const shared = await shareableOutputRevision(db, scope, outputId);
	if (shared?.revision.id !== revisionId || shared.output.kind === "video")
		return null;
	// Uploaded originals can contain comments or hidden data outside Tedix's
	// read-only projection. Never return their references on a client share.
	const body = asRecord(parseJson(shared.revision.content));
	return body && !body.file ? shared : null;
}

/** Direct reads use the exact selection, independently of the listing. */
export async function readGrantedClientShareFile(
	db: DbQueryClient,
	link: OsShareLinkRow,
	outputId: string,
) {
	const file = clientSharePlan(link)?.files.find(
		(file) => file.id === outputId,
	);
	if (!file) return null;
	const shared = await readClientShareFile(
		db,
		{ organizationId: link.organizationId, workspaceId: link.resourceId },
		file.id,
		file.revisionId,
	);
	return shared ? { ...shared, title: file.title } : null;
}
