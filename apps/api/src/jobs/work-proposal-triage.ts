import { coreDb } from "@tedix/db/core-store/scope";
import { WorkFactoryError } from "@tedix/db/queries/work-items/factory-state";
import { retireStaleProposalDigests } from "@tedix/db/queries/work-items/proposal-digests";
import { listProposalsToJudge } from "@tedix/db/queries/work-items/proposal-triage";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { judgeProposal } from "./work-proposal-classification";
import { deliverProposalDigests } from "./work-proposal-digest-delivery";

export async function runWorkProposalTriage(env: CloudflareEnv, tick: number) {
	const db = coreDb(env);
	const proposals = await listProposalsToJudge(
		db,
		new Date(tick).toISOString(),
		24,
	);
	const counts: Record<string, number> = { proposals: proposals.length };
	// Judge proposals in order so later items can see earlier acceptances in their project.
	for (const item of proposals) {
		let outcome: string;
		try {
			outcome = await judgeProposal({ db, env }, item, tick);
		} catch (error) {
			outcome =
				error instanceof WorkFactoryError && error.code === "NOT_READY"
					? "changed"
					: "failed";
			if (outcome === "failed")
				console.warn(
					"work_proposal_triage_failed",
					item.id,
					safeExceptionTopology(error),
				);
		}
		counts[outcome] = (counts[outcome] ?? 0) + 1;
	}
	await retireStaleProposalDigests(db, new Date(tick).toISOString());
	counts.digests = await deliverProposalDigests(db, tick);
	return counts;
}
