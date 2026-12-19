import { coreDb } from "@tedix/db/core-store/scope";
import { listDeckSweepOrganizations } from "@tedix/db/queries/work-items/deck-sweep";
import { retireStaleLaneDelegationRequests } from "@tedix/db/queries/work-items/lane-delegation-requests";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { sweepOrganizationDeck } from "./deck-organization-sweep";

const DECK_SWEEP_ORG_PAGE = 50;

/** Every-15-minute tick: every learning organization in id pages; bounded recipients and cards each. */
export async function sweepDeckPipeline(
	env: CloudflareEnv,
	scheduledTime = Date.now(),
): Promise<Record<string, number>> {
	const db = coreDb(env);
	const now = new Date(scheduledTime);
	const totals = { organizations: 0, retired: 0, merged: 0, errors: 0 };
	// Lane permission cards retire in every organization, deck learning or not.
	try {
		totals.retired += await retireStaleLaneDelegationRequests(db, {
			now: now.toISOString(),
		});
	} catch (error) {
		totals.errors += 1;
		console.error("lane permission card sweep failed", {
			exception: safeExceptionTopology(error),
		});
	}
	let afterId: string | undefined;
	for (;;) {
		const page = await listDeckSweepOrganizations(
			db,
			DECK_SWEEP_ORG_PAGE,
			afterId,
		);
		for (const orgId of page) {
			try {
				const receipt = await sweepOrganizationDeck(db, orgId, now, env);
				totals.organizations += 1;
				totals.retired += receipt.retired;
				totals.merged += receipt.merged;
				totals.errors += receipt.errors;
			} catch (error) {
				totals.errors += 1;
				console.error("deck sweep failed", {
					orgId,
					exception: safeExceptionTopology(error),
				});
			}
		}
		if (page.length < DECK_SWEEP_ORG_PAGE) break;
		afterId = page[page.length - 1];
	}
	return totals;
}
