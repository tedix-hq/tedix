import {
	and,
	eq,
	exists,
	gt,
	inArray,
	isNotNull,
	isNull,
	or,
	sql,
} from "drizzle-orm";
import { OsDerivedAccessEnvelopeSchema } from "@tedix/api-contract/schemas/os-collaboration";
import { workspaceFileStanding } from "@tedix/api-contract/utils/workspace-file-standing";
import type { DbQueryClient } from "../../query-client";
import {
	osWorkspaceResources,
	workspaceOutputIndex as index,
} from "../../schema-pg/tables/workspaces";

/** Keeps the text of a saved revision for search; false while its entry is not listed yet. */
export async function indexCurrentOutputBody(
	db: DbQueryClient,
	revision: { organizationId: string; outputId: string; id: string },
	text: string,
	uploadWorkspaceId?: string,
): Promise<boolean> {
	const empty = isNull(index.bodySearchText);
	const updated = await db
		.update(index)
		.set({ bodySearchText: text })
		.where(
			and(
				eq(index.organizationId, revision.organizationId),
				eq(index.outputId, revision.outputId),
				eq(index.revisionId, revision.id),
				eq(index.isCurrent, 1),
				uploadWorkspaceId === undefined
					? empty
					: and(
							// The preview body may already have been projected as empty.
							or(empty, eq(index.bodySearchText, "")),
							eq(index.workspaceId, uploadWorkspaceId),
							exists(
								db
									.select({ id: osWorkspaceResources.id })
									.from(osWorkspaceResources)
									.where(
										and(
											eq(osWorkspaceResources.id, revision.outputId),
											eq(
												osWorkspaceResources.organizationId,
												revision.organizationId,
											),
											eq(osWorkspaceResources.workspaceId, uploadWorkspaceId),
											eq(osWorkspaceResources.providerId, "tedix"),
											eq(osWorkspaceResources.resourceType, "file"),
											eq(osWorkspaceResources.status, "active"),
										),
									),
							),
						),
			),
		)
		.returning({ outputId: index.outputId });
	return updated.length > 0;
}

/** A bounded page of the saved revisions not yet projected into body search. */
export async function listUnindexedOutputBodies(
	db: DbQueryClient,
	after: number,
	limit: number,
) {
	return db
		.select({
			sequence: index.sequence,
			id: index.revisionId,
			organizationId: index.organizationId,
			outputId: index.outputId,
			bodyR2Key: index.bodyR2Key,
			contentSha256: index.contentSha256,
			contentBytes: index.contentBytes,
		})
		.from(index)
		.where(
			and(
				eq(index.isCurrent, 1),
				isNull(index.bodySearchText),
				isNotNull(index.bodyR2Key),
				inArray(index.outputKind, ["document", "presentation"]),
				gt(index.sequence, after),
			),
		)
		.orderBy(index.sequence)
		.limit(limit);
}

/** Only current uploads readable on workspace authority alone may supply evidence. */
export async function readWorkspaceFileStanding(
	db: DbQueryClient,
	scope: { organizationId: string; workspaceId: string },
) {
	const headerLength = 8192;
	const fileLimit = 500;
	const rows = await db
		.select({
			outputId: index.outputId,
			revisionId: index.revisionId,
			revision: index.revision,
			title: index.title,
			accessEnvelope: index.accessEnvelope,
			header: sql<
				string | null
			>`left(${index.bodySearchText}, ${headerLength})`,
		})
		.from(index)
		.innerJoin(
			osWorkspaceResources,
			and(
				eq(osWorkspaceResources.organizationId, index.organizationId),
				eq(osWorkspaceResources.workspaceId, index.workspaceId),
				eq(osWorkspaceResources.id, index.outputId),
				eq(osWorkspaceResources.providerId, "tedix"),
				eq(osWorkspaceResources.resourceType, "file"),
				eq(osWorkspaceResources.status, "active"),
			),
		)
		.where(
			and(
				eq(index.organizationId, scope.organizationId),
				eq(index.workspaceId, scope.workspaceId),
				eq(index.isCurrent, 1),
				eq(index.status, "active"),
			),
		)
		.limit(fileLimit + 1);
	// A partial file set cannot establish a unique replacement or precedence.
	if (rows.length > fileLimit) return [];
	return workspaceFileStanding(
		rows.flatMap(({ accessEnvelope, header, ...version }) => {
			try {
				const access = OsDerivedAccessEnvelopeSchema.safeParse(
					JSON.parse(accessEnvelope ?? "null"),
				);
				if (!access.success || access.data.sources.length) return [];
			} catch {
				return [];
			}
			const text =
				header?.length === headerLength
					? header.slice(0, Math.max(0, header.lastIndexOf("\n")))
					: (header ?? "");
			return [{ ...version, text }];
		}),
		new Date().toISOString().slice(0, 10),
	);
}
