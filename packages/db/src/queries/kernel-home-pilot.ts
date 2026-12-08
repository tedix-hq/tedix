import { and, asc, eq, isNull } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import type { DbQueryClient } from "../query-client";
import {
	kernelConversationGrants,
	kernelWakeQueue,
	tediArtifacts,
} from "../schema/cognitive-runtime";
import { kernelRequests } from "../schema/kernel-requests";
import { listKernelRequestEvents } from "./kernel-requests";

/** Rows read per family while the pilot copy catches up with the shared store. */
export const HOME_PILOT_PAGE_LIMIT = 200;

/** One Home request by id; the caller decides who may see it. */
export async function getKernelRequestForHomePilot(
	db: DbQueryClient,
	input: { organizationId: string; id: string },
) {
	const table = coreTable(db, kernelRequests);
	return (
		await db
			.select()
			.from(table)
			.where(
				and(
					eq(table.organizationId, input.organizationId),
					eq(table.id, input.id),
				),
			)
			.limit(1)
	)[0];
}

/**
 * Everything the pilot copies for one Home request: its history, and the
 * grants, wake entries and artifact references of its conversation.
 */
export async function readHomePilotSource(
	db: DbQueryClient,
	input: { organizationId: string; id: string },
) {
	const request = await getKernelRequestForHomePilot(db, input);
	if (!request) return undefined;
	const events = await listKernelRequestEvents(db, {
		organizationId: request.organizationId,
		ownerUserId: request.ownerUserId,
		id: request.id,
	});
	if (!request.conversationId)
		return { request, events, grants: [], wakes: [], artifacts: [] };
	const grantTable = coreTable(db, kernelConversationGrants);
	const wakeTable = coreTable(db, kernelWakeQueue);
	const artifactTable = coreTable(db, tediArtifacts);
	const [grants, wakes, artifacts] = await Promise.all([
		db
			.select({
				userId: grantTable.granteeDescopeUserId,
				access: grantTable.access,
			})
			.from(grantTable)
			.where(
				and(
					eq(grantTable.organizationId, request.organizationId),
					eq(grantTable.conversationId, request.conversationId),
				),
			)
			.limit(HOME_PILOT_PAGE_LIMIT),
		db
			.select()
			.from(wakeTable)
			.where(
				and(
					eq(wakeTable.organizationId, request.organizationId),
					eq(wakeTable.parentConversationId, request.conversationId),
				),
			)
			.orderBy(asc(wakeTable.queuedAt), asc(wakeTable.id))
			.limit(HOME_PILOT_PAGE_LIMIT),
		// Reference metadata only: the access envelope stays in the shared store.
		db
			.select({
				id: artifactTable.id,
				tediId: artifactTable.tediId,
				runId: artifactTable.runId,
				kind: artifactTable.kind,
				name: artifactTable.name,
				mimeType: artifactTable.mimeType,
				uri: artifactTable.uri,
				sizeBytes: artifactTable.sizeBytes,
				contentDigest: artifactTable.contentDigest,
				publicationState: artifactTable.publicationState,
				createdAt: artifactTable.createdAt,
			})
			.from(artifactTable)
			.where(
				and(
					eq(artifactTable.organizationId, request.organizationId),
					eq(artifactTable.conversationId, request.conversationId),
				),
			)
			.orderBy(asc(artifactTable.createdAt), asc(artifactTable.id))
			.limit(HOME_PILOT_PAGE_LIMIT),
	]);
	return { request, events, grants, wakes, artifacts };
}

/** Acknowledge a wake entry once; a later call leaves the first time in place. */
export async function acknowledgeKernelWakeOnce(
	db: DbQueryClient,
	input: { organizationId: string; id: string; ackedAt: string },
): Promise<void> {
	const table = coreTable(db, kernelWakeQueue);
	await db
		.update(table)
		.set({ ackedAt: input.ackedAt })
		.where(
			and(
				eq(table.organizationId, input.organizationId),
				eq(table.id, input.id),
				isNull(table.ackedAt),
			),
		);
}
