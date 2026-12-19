import type { AppRuntimeWorkReadSchema } from "@tedix/api-contract/schemas/os-app-runtime";
import { createCommitResolver } from "@tedix/db/queries/git-commit-aliases";
import { findRepositoryPushObservations } from "@tedix/db/queries/repository-push-observations";
import {
	listLatestWorkAttemptSummaries,
	listLiveWorkAttemptHolders,
} from "@tedix/db/queries/work-items/attempt-reads";
import {
	getProjectWorkGroup,
	listWorkCases,
} from "@tedix/db/queries/work-items/case-reads";
import { readWorkGroupChanges } from "@tedix/db/queries/work-items/events";
import { listGroupVerificationEvidence } from "@tedix/db/queries/work-items/evidence";
import { readWorkListReadiness } from "@tedix/db/queries/work-items/list-readiness";
import { listActiveWorkItemBlockers } from "@tedix/db/queries/work-items/relations";
import { sumWorkItemRunCosts } from "@tedix/db/queries/work-items/work-run-costs";
import { listWorkItemsPage } from "@tedix/db/queries/work-items/work-item-lists";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { z } from "zod";
import { createError, ErrorCodes } from "../rpc/orpc";

type GroupRead = Extract<
	z.infer<typeof AppRuntimeWorkReadSchema>,
	{
		view: "groups" | "group" | "groupChanges";
	}
>;

const BLOCKER_LIMIT = 100;

function forbidden() {
	return createError(
		ErrorCodes.FORBIDDEN,
		"Work group is not permitted for this slot",
	);
}

function evidenceHref(value: string | null) {
	if (!value) return null;
	try {
		const url = new URL(value);
		return url.protocol === "https:" && !url.username && !url.password
			? url.href
			: null;
	} catch {
		return null;
	}
}

export async function readWorkspaceWorkGroup(
	db: DbQueryClient,
	orgId: string,
	args: GroupRead,
) {
	const scope = { orgId, projectId: args.projectId };
	if (args.view === "groups") {
		const page = await listWorkCases(db, {
			...scope,
			cursor: args.cursor,
			limit: args.limit,
		});
		return {
			data: {
				groups: page.data.map(({ id, title, stage }) => ({ id, title, stage })),
				nextCursor: page.nextCursor,
			},
			count: page.data.length,
		};
	}

	const epicScope = { ...scope, epicId: args.epicId };
	const group = await getProjectWorkGroup(db, epicScope);
	if (!group) throw forbidden();
	if (args.view === "groupChanges") {
		const data = await readWorkGroupChanges(db, { ...args, orgId });
		return { data, count: data.changes.length };
	}

	const readAt = new Date().toISOString();
	const selectedIds = args.workItemIds
		? [...new Set(args.workItemIds)]
		: undefined;
	const offset = selectedIds ? 0 : args.offset;
	const limit = selectedIds?.length ?? args.limit;
	const page = await listWorkItemsPage(db, {
		...epicScope,
		offset,
		limit,
		workItemIds: selectedIds,
	});
	if (selectedIds && page.data.length !== selectedIds.length) throw forbidden();
	const workItemIds = page.data.map(({ id }) => id);
	const accepted = page.data
		.filter(({ disposition }) => disposition === "accepted")
		.map(({ id }) => id);
	const [readiness, holders, attempts, blockers, costs, evidence] =
		await Promise.all([
			readWorkListReadiness(db, {
				orgId,
				workItemIds: accepted,
				observedAt: readAt,
				includeWaitingFor: true,
			}),
			listLiveWorkAttemptHolders(db, { orgId, workItemIds }),
			listLatestWorkAttemptSummaries(db, {
				orgId,
				workItemIds,
				includeDelivery: true,
				includeCommitProof: true,
				includeCiEvidence: true,
			}),
			accepted.length
				? listActiveWorkItemBlockers(db, orgId, accepted, {
						projectId: args.projectId,
						limit: BLOCKER_LIMIT + 1,
					})
				: [],
			sumWorkItemRunCosts(db, { orgId, workItemIds }),
			listGroupVerificationEvidence(db, orgId, workItemIds),
		]);

	// Match the first settlement commit of each row against observed pushes in
	// this project. Ship results come from the actual push that carried it.
	const headByItem = new Map(
		[...attempts].flatMap(([id, attempt]) => {
			const sha = attempt.commitProof?.shas[0];
			return sha ? [[id, sha] as const] : [];
		}),
	);
	const shas = [...new Set(headByItem.values())];
	const resolver = createCommitResolver(db);
	const [pushes] = shas.length
		? await Promise.all([
				findRepositoryPushObservations(db, {
					...scope,
					shas,
					since: page.data.map(({ createdAt }) => createdAt).sort()[0]!,
				}),
				resolver.resolveMany(shas),
			])
		: [[]];
	const shipByCommit = new Map<string, (typeof pushes)[number]>();
	for (const push of pushes) {
		if (!Object.keys(push.shipResults).length) continue;
		for (const sha of [push.sha, ...push.commitShas])
			shipByCommit.set(sha, push);
	}

	const rows = await Promise.all(
		page.data.map(
			async ({ id, title, disposition, createdAt, updatedAt }, index) => {
				const holder = holders.get(id);
				const attempt = attempts.get(id);
				const readinessRow = readiness.get(id)?.row;
				const head = headByItem.get(id);
				const ship = head
					? shipByCommit.get(await resolver.canonicalCommit(head))
					: undefined;
				const proof = evidence[index]!;
				return {
					id,
					title,
					disposition,
					createdAt,
					updatedAt: updatedAt ?? createdAt,
					readiness: readinessRow
						? {
								state: readinessRow.state,
								ready: readinessRow.ready,
								waitingFor: readinessRow.waitingFor ?? null,
							}
						: null,
					blockers: blockers
						.slice(0, BLOCKER_LIMIT)
						.filter((row) => row.workItemId === id)
						.map(({ id, title }) => ({ id, title })),
					activeAgent:
						holder && (!holder.expiresAt || holder.expiresAt > readAt)
							? {
									attemptId: holder.attemptId,
									executorId: holder.executorId,
									executorType: holder.executorType,
									startedAt: holder.startedAt,
									heartbeatAt: holder.heartbeatAt,
								}
							: null,
					ci: attempt?.ci ?? null,
					ship: ship
						? {
								sha: ship.sha,
								pushedAt: ship.createdAt,
								results: Object.fromEntries(
									Object.entries(ship.shipResults).map(([surface, result]) => [
										surface,
										{
											...result,
											evidenceUrl: evidenceHref(result.evidenceUrl),
										},
									]),
								),
							}
						: null,
					verification: {
						verifiedAt: attempt?.delivery?.verifiedAt ?? null,
						evidence: proof.data.map(
							({ id, kind, disposition, submittedAt, uri }) => ({
								id,
								kind,
								disposition,
								submittedAt,
								href: evidenceHref(uri),
							}),
						),
						hasMore: proof.nextCursor !== null,
					},
					cost: costs.get(id) ?? null,
				};
			},
		),
	);
	return {
		data: {
			group,
			readAt,
			rows,
			blockersTruncated: blockers.length > BLOCKER_LIMIT,
			nextOffset:
				offset + rows.length < page.total && offset + rows.length <= 10000
					? offset + rows.length
					: null,
		},
		count: rows.length,
	};
}
