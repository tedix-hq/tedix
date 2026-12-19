import type { FactoryWeightProposal } from "@tedix/api-contract/schemas/os-card-review";
import {
	factoryWeightSamples,
	proposeFactoryWeights,
	weightProposalText,
} from "@tedix/api-contract/utils/card-review-weights";
import type { DbClient } from "@tedix/db/client";
import {
	listFactoryWeightProposals,
	saveFactoryWeightProposals,
} from "@tedix/db/queries/factory-weights";
import { listFactoryVerdictEvents } from "@tedix/db/queries/learning-interactions";
import { listCardSourceApps } from "@tedix/db/queries/os-workspaces/work-apps";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import {
	factoryKey,
	type WeightUnit,
	weightUnits,
} from "./factory-weight-manifest";
import {
	applyProposal,
	proposeRule,
	ruleStatus,
} from "./factory-weight-revisions";

/**
 * Weekly factory weight update. For every Card review or Deck factory source
 * whose `scoring.weightUpdate.mode` is shadow or enforce, it fits new feature
 * weights from that source's verdicts and keeps the proposal and its report
 * on the organization. Shadow stops there. Enforce also writes the proposal
 * into the source's rules sheet as a proposed rule; once a person accepts
 * that row, a later pass writes the stored weights into the app's config as
 * a new app revision. Nothing is applied without that acceptance.
 */

const DAY_MS = 86_400_000;
/** Weekly cadence; an hour of slack keeps a daily tick from slipping a day. */
const CADENCE_MS = 7 * DAY_MS - 3_600_000;
const LOOKBACK_MS = 90 * DAY_MS;
const EVENT_LIMIT = 2_000;
const APP_LIMIT = 200;

type WeightUpdateCounts = {
	sources: number;
	insufficient: number;
	noChange: number;
	shadow: number;
	proposed: number;
	pending: number;
	applied: number;
	rejected: number;
	stale: number;
	skipped: number;
	failed: number;
};

/** One organization's pass; returns its proposals after the pass. */
async function updateOrganizationFactoryWeights(
	db: DbClient,
	organizationId: string,
	units: readonly WeightUnit[],
	now: Date,
	counts: WeightUpdateCounts,
) {
	const proposals = await listFactoryWeightProposals(db, organizationId);
	const groups = new Map<string, WeightUnit[]>();
	for (const unit of units)
		groups.set(factoryKey(unit.source), [
			...(groups.get(factoryKey(unit.source)) ?? []),
			unit,
		]);
	let changed = false;
	const upsert = (proposal: FactoryWeightProposal) => {
		const index = proposals.findIndex(
			(entry) => entry.factoryKey === proposal.factoryKey,
		);
		if (index >= 0) proposals[index] = proposal;
		else proposals.push(proposal);
		changed = true;
	};
	for (const [key, group] of groups) {
		counts.sources += 1;
		const primary = group.find((unit) => unit.source.rules) ?? group[0]!;
		const mode = group.some(
			(unit) => unit.source.scoring?.weightUpdate?.mode === "enforce",
		)
			? ("enforce" as const)
			: ("shadow" as const);
		const latest = proposals.find((entry) => entry.factoryKey === key);
		if (latest?.status === "proposed" && latest.ruleId) {
			const status = await ruleStatus(
				db,
				organizationId,
				primary.source,
				latest.ruleId,
			);
			if (status === "accepted") {
				const applied =
					mode === "enforce"
						? await applyProposal(db, group, latest)
						: { status: "stale" as const, appliedTo: [] };
				upsert({
					...latest,
					status: applied.status,
					decidedAt: now.toISOString(),
					...(applied.appliedTo.length ? { appliedTo: applied.appliedTo } : {}),
				});
				counts[applied.status] += 1;
			} else if (status === "rejected") {
				upsert({ ...latest, status: "rejected", decidedAt: now.toISOString() });
				counts.rejected += 1;
			} else counts.pending += 1;
			continue;
		}
		if (latest && now.getTime() - Date.parse(latest.createdAt) < CADENCE_MS) {
			counts.skipped += 1;
			continue;
		}
		const events = await listFactoryVerdictEvents(db, {
			organizationId,
			classPrefix: `factory:${primary.source.label}:`,
			since: new Date(now.getTime() - LOOKBACK_MS).toISOString(),
			limit: EVENT_LIMIT,
		});
		const fitted = proposeFactoryWeights({
			source: primary.source,
			samples: factoryWeightSamples(primary.source, events),
		});
		const { status: fitStatus, ...fit } = fitted;
		const ruleId = `weights-${now.toISOString().slice(0, 10)}`;
		let status: FactoryWeightProposal["status"] =
			fitStatus === "ready" ? "shadow" : fitStatus;
		let note = fit.report.note;
		if (fitStatus === "ready" && mode === "enforce") {
			const written = await proposeRule(
				db,
				organizationId,
				primary.source,
				ruleId,
				weightProposalText(fit),
			);
			if (written) status = "proposed";
			else
				note = "No rules sheet with id, text and status columns to propose in";
		}
		upsert({
			id: crypto.randomUUID(),
			factoryKey: key,
			sourceLabel: primary.source.label,
			workspaceId: primary.source.workspaceId,
			mode,
			createdAt: now.toISOString(),
			status,
			ruleId: status === "proposed" ? ruleId : null,
			...fit,
			report: { ...fit.report, ...(note ? { note } : {}) },
		});
		if (status === "insufficient") counts.insufficient += 1;
		else if (status === "no_change") counts.noChange += 1;
		else if (status === "proposed") counts.proposed += 1;
		else counts.shadow += 1;
	}
	if (changed) await saveFactoryWeightProposals(db, organizationId, proposals);
	return proposals;
}

export async function updateFactoryWeights(db: DbClient, now: Date) {
	const counts: WeightUpdateCounts = {
		sources: 0,
		insufficient: 0,
		noChange: 0,
		shadow: 0,
		proposed: 0,
		pending: 0,
		applied: 0,
		rejected: 0,
		stale: 0,
		skipped: 0,
		failed: 0,
	};
	const rows = await listCardSourceApps(db, {
		weightUpdateOnly: true,
		limit: APP_LIMIT,
	});
	const byOrg = new Map<string, WeightUnit[]>();
	for (const unit of weightUnits(rows))
		byOrg.set(unit.organizationId, [
			...(byOrg.get(unit.organizationId) ?? []),
			unit,
		]);
	for (const [organizationId, units] of byOrg) {
		try {
			await updateOrganizationFactoryWeights(
				db,
				organizationId,
				units,
				now,
				counts,
			);
		} catch (error) {
			counts.failed += 1;
			console.error(
				JSON.stringify({
					event: "factory_weight_update_failed",
					organizationId,
					exception: safeExceptionTopology(error),
				}),
			);
		}
	}
	return counts;
}
