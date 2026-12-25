import {
	WorkProposalVerdictSchema,
	type WorkProposalVerdict,
} from "@tedix/api-contract/schemas/work-proposal-triage";
import type { DbClient } from "@tedix/db/client";
import { getProjectByIdForOrganization } from "@tedix/db/queries/projects/crud";
import { createWorkInteraction } from "@tedix/db/queries/work-items/interaction-creation";
import { getWorkInteraction } from "@tedix/db/queries/work-items/interaction-reads";
import {
	PROPOSAL_DIGEST_SCHEMA,
	PROPOSAL_TRIAGE_ACTOR,
} from "@tedix/db/queries/work-items/proposal-digests";
import { listUndeliveredProposalHolds } from "@tedix/db/queries/work-items/proposal-triage";
import { humanOwner, lookupHumanOwner } from "./work-proposal-owner";

async function digestId(
	orgId: string,
	ownerId: string,
	tick: number,
	verdictIds: string[],
) {
	const hash = new Uint8Array(
		await crypto.subtle.digest(
			"SHA-256",
			new TextEncoder().encode(
				JSON.stringify([
					PROPOSAL_DIGEST_SCHEMA,
					orgId,
					ownerId,
					tick,
					verdictIds,
				]),
			),
		),
	);
	const hex = [...hash.slice(0, 16)]
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20)}`;
}

export async function deliverProposalDigests(db: DbClient, tick: number) {
	const now = new Date(tick).toISOString();
	const held = await listUndeliveredProposalHolds(db, now);
	const projectOwnerIds = new Map<string, string | null>();
	const resolvedOwnerIds = new Map<string, string | null>();
	async function resolveOwner(
		db: DbClient,
		orgId: string,
		userId: string | null,
	) {
		const key = JSON.stringify([orgId, userId]);
		let ownerId = resolvedOwnerIds.get(key);
		if (ownerId === undefined) {
			ownerId = await lookupHumanOwner(db, orgId, userId);
			resolvedOwnerIds.set(key, ownerId);
		}
		return ownerId;
	}
	const groups = new Map<
		string,
		{
			orgId: string;
			ownerId: string;
			rows: { id: string; title: string; verdict: WorkProposalVerdict }[];
		}
	>();
	for (const item of held) {
		const verdict = WorkProposalVerdictSchema.safeParse(item.proposalVerdict);
		if (!verdict.success) continue;
		const projectKey = JSON.stringify([item.orgId, item.projectId]);
		let projectOwnerId = projectOwnerIds.get(projectKey);
		if (projectOwnerId === undefined) {
			const project = item.projectId
				? await getProjectByIdForOrganization(db, item.orgId, item.projectId)
				: null;
			projectOwnerId = project?.ownerUserId ?? null;
			projectOwnerIds.set(projectKey, projectOwnerId);
		}
		const ownerId = await humanOwner(db, item, projectOwnerId, resolveOwner);
		if (!ownerId) continue;
		const key = JSON.stringify([item.orgId, ownerId]);
		const row = { id: item.id, title: item.title, verdict: verdict.data };
		const group = groups.get(key);
		if (group) group.rows.push(row);
		else groups.set(key, { orgId: item.orgId, ownerId, rows: [row] });
	}
	let delivered = 0;
	for (const { orgId, ownerId, rows } of groups.values()) {
		const verdictIds = rows.map(({ verdict }) => verdict.id).sort();
		const id = await digestId(orgId, ownerId, tick, verdictIds);
		if (await getWorkInteraction(db, { orgId, interactionId: id })) continue;
		const lines = rows.map(
			({ id, title, verdict }) =>
				`- [${
					title
						.replace(/[^\p{L}\p{N}\s.,:;!?'-]/gu, "")
						.replace(/\s+/gu, " ")
						.slice(0, 100) || "Open Work"
				}](/work/items/${id})\n  ${verdict.reason} ${verdict.recommendation}`,
		);
		await createWorkInteraction(db, {
			id,
			orgId,
			workItemId: rows[0]!.id,
			kind: "coordination",
			creator: PROPOSAL_TRIAGE_ACTOR,
			targetType: "user",
			targetId: ownerId,
			subject: "Work proposals for your decision",
			prompt: `Review these proposals and decide what should happen to each.\n\n${lines.join("\n")}`,
			metadata: {
				schema: PROPOSAL_DIGEST_SCHEMA,
				triage: { status: "ok", urgency: "now" },
				proposalVerdictIds: verdictIds,
				proposalWorkItemIds: rows.map(({ id }) => id),
			},
			now,
		});
		delivered++;
	}
	return delivered;
}
