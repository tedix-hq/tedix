import type { DbClient } from "@tedix/db/client";
import {
	getCommitmentFollowupTarget,
	listCommitmentDigestItems,
	insertCommitmentDigest,
	recordCommitmentFollowupAttention,
} from "@tedix/db/queries/work-items/commitment-digests";
import { type CommitmentChange } from "@tedix/db/queries/work-items/commitment-changes";
import { preferredVerificationDelegate } from "@tedix/db/queries/work-items/delegated-approvals";

export async function ensureCommitmentFollowup(
	db: DbClient,
	change: CommitmentChange,
	now: string,
): Promise<string | null> {
	const work = await getCommitmentFollowupTarget(db, change, now);
	if (!work) return null;
	const commitmentKey =
		change.kind === "interaction"
			? `interaction:${change.objectId}`
			: `work:${work.id}`;
	const dedupeKey = `${commitmentKey}:${now.slice(0, 10)}`;
	const decisionClass =
		change.state === "overdue"
			? "deadline.owner.commitment"
			: "personal.proposal.commitment";
	if (work.openInteractionId) {
		await recordCommitmentFollowupAttention(db, {
			orgId: change.orgId,
			interactionId: work.openInteractionId,
			commitmentKey,
			dedupeKey,
			decisionClass,
		});
		return work.openInteractionId;
	}
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(
			`${change.orgId}:commitment-digest:${work.ownerId}:${now.slice(0, 10)}`,
		),
	);
	const hex = Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
	const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
	const target = await preferredVerificationDelegate(
		db,
		change.orgId,
		work.ownerId,
	);
	const rows = await listCommitmentDigestItems(db, {
		orgId: change.orgId,
		ownerId: work.ownerId,
		now,
	});
	if (!rows.length) return null;
	const items = rows.slice(0, 200);
	return insertCommitmentDigest(db, {
		id,
		orgId: change.orgId,
		ownerId: work.ownerId,
		tediId: change.tediId,
		workItemIds: items.map((row) => row.id),
		subject: `Commitment digest: ${now.slice(0, 10)}`,
		prompt: `Review these idle or overdue commitments and continue the next safe step within existing authority. Escalate only actions reserved for a person. This digest grants no approval or Attempt.\n${items.map((row) => `- ${row.title} (/work/items/${row.id})`).join("\n")}${rows.length > 200 ? "\nMore commitments are available in Work." : ""}`,
		target: target ?? { type: work.targetType, id: work.personId },
		now,
	});
}
