/** Names the runs behind pending credit estimates and recent credit charges. */

import type {
	BillingCreditRuns,
	CreditRun,
} from "@tedix/api-contract/schemas/billing-credit-runs";
import type {
	WalletCreditRun,
	WalletCreditRuns,
} from "@tedix/api-contract/schemas/billing-wallet";
import { getMembersByOrganization } from "@tedix/db/queries/member-memberships";
import { listManagedExecutionWorkReferences } from "@tedix/db/queries/provider-executions";
import { getTedisByOrganization } from "@tedix/db/queries/tedi-roster";
import type { DbClient } from "@tedix/db/client";

/** `userId` limits the read to one member's own runs; null reads them all. */
export async function nameCreditRuns(
	db: DbClient,
	organizationId: string,
	userId: string | null,
	runs: WalletCreditRuns,
): Promise<BillingCreditRuns> {
	const keys = [...runs.pending.items, ...runs.charged.items].flatMap(
		({ idempotencyKey }) => (idempotencyKey ? [idempotencyKey] : []),
	);
	const [references, tedis, members] = await Promise.all([
		listManagedExecutionWorkReferences(db, organizationId, keys),
		getTedisByOrganization(db, organizationId),
		getMembersByOrganization(db, organizationId, {
			status: "active",
			limit: Number.MAX_SAFE_INTEGER,
		}),
	]);
	const workByHold = new Map(references.map((row) => [row.holdId, row]));
	const tediNames = new Map(tedis.map((tedi) => [tedi.id, tedi.name]));
	const people = new Map(
		members.map((member) => [
			member.descopeUserId,
			member.name?.trim() || member.email,
		]),
	);
	const name = (run: WalletCreditRun): CreditRun => {
		const work = workByHold.get(run.holdId);
		return {
			runId: run.runId,
			kind: work
				? "work"
				: run.tediId
					? "tedi"
					: run.userId
						? "chat"
						: "background",
			title: work?.title ?? null,
			workItemId: work?.workItemId ?? null,
			source: run.source,
			tedi: run.tediId ? (tediNames.get(run.tediId) ?? null) : null,
			person: run.userId ? (people.get(run.userId) ?? null) : null,
			calls: run.calls,
			ranAt: new Date(run.ranAt).toISOString(),
		};
	};
	return {
		scope: userId === null ? "organization" : "own",
		pending: {
			items: runs.pending.items.map((run) => ({
				...name(run),
				estimatedCredits: run.estimatedCredits,
				reportedAt: new Date(run.reportedAt).toISOString(),
			})),
			hasMore: runs.pending.hasMore,
		},
		charged: {
			items: runs.charged.items.map((run) => ({
				...name(run),
				estimatedCredits: run.estimatedCredits,
				chargedCredits: run.chargedCredits,
				chargedAt: new Date(run.chargedAt).toISOString(),
			})),
			hasMore: runs.charged.hasMore,
			since: new Date(runs.charged.since).toISOString(),
		},
	};
}
