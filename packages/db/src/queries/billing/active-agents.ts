/**
 * Active managed agents per billing period: a tedi or a registered external
 * agent with at least one run or gateway tool call inside the period. The
 * count and the agent list feed the organization's bill at the plan's
 * per-agent price (pricing note 3fa5ca99: about EUR 15 per active agent).
 */

import { and, eq } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { anyIds } from "../../core-store/dialect";
import { billingPlanVersions as schemaBillingPlanVersions } from "../../schema/billing";
import { externalAgentPrincipals as schemaExternalAgentPrincipals } from "../../schema/external-agent-identity";
import { tedis as schemaTedis } from "../../schema/tedis";
import {
	activeExternalPrincipalIds,
	activeTediIds,
} from "./active-agent-activity";
import type { BillingActivityPeriod } from "./activity-period";

export type ListActiveBillingAgentsParams = BillingActivityPeriod;

export interface ActiveBillingAgent {
	kind: "tedi" | "external_agent";
	/** tedi id or external agent principal id. */
	id: string;
	name: string;
	/** Latest observed activity timestamp inside the period. */
	lastActivityAt: string;
}

/**
 * The managed agents active in one billing period, with display names.
 * Tedis and external principals that have since been retired still count —
 * the period's activity, not current liveness, is what is billed.
 */
export async function listActiveBillingAgents(
	db: DbClient,
	params: ListActiveBillingAgentsParams,
): Promise<ActiveBillingAgent[]> {
	const [tediActivity, externalActivity] = await Promise.all([
		activeTediIds(db, params),
		activeExternalPrincipalIds(db, params),
	]);

	const agents: ActiveBillingAgent[] = [];
	const tediIds = [...tediActivity.keys()];
	if (tediIds.length) {
		const tedis = coreTable(db, schemaTedis);
		const names = await db
			.select({
				id: tedis.id,
				name: tedis.name,
				displayName: tedis.displayName,
			})
			.from(tedis)
			.where(
				and(
					eq(tedis.organizationId, params.organizationId),
					anyIds(db, tedis.id, tediIds),
				),
			);
		const nameById = new Map(
			names.map((row) => [
				row.id,
				row.displayName?.trim() || row.name?.trim() || row.id,
			]),
		);
		for (const [id, lastActivityAt] of tediActivity)
			agents.push({
				kind: "tedi",
				id,
				name: nameById.get(id) ?? id,
				lastActivityAt,
			});
	}

	const principalIds = [...externalActivity.keys()];
	if (principalIds.length) {
		const principals = coreTable(db, schemaExternalAgentPrincipals);
		const names = await db
			.select({ id: principals.id, displayName: principals.displayName })
			.from(principals)
			.where(
				and(
					eq(principals.organizationId, params.organizationId),
					anyIds(db, principals.id, principalIds),
				),
			);
		const nameById = new Map(
			names.map((row) => [row.id, row.displayName?.trim() || row.id]),
		);
		for (const [id, lastActivityAt] of externalActivity)
			agents.push({
				kind: "external_agent",
				id,
				name: nameById.get(id) ?? id,
				lastActivityAt,
			});
	}

	agents.sort(
		(a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
	);
	return agents;
}

export interface PlanAgentPricing {
	/** Per-active-agent monthly price in micros. */
	activeAgentMicros: number;
	/** A cheaper price for each agent beyond `aboveAgents`, when the plan has one. */
	activeAgentVolume: { aboveAgents: number; micros: number } | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveMicros(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? Math.floor(value)
		: 0;
}

/**
 * The plan version's per-active-agent pricing, carried in plan metadata as
 * `pricing` (`BillingPlanPricingMetadataSchema`): `activeAgentMicros` per
 * active agent, optionally dropping to `activeAgentVolume.micros` for every
 * agent beyond `aboveAgents`. Absent or non-positive values mean the meter is
 * not priced on that plan version: 0.
 */
export async function getPlanAgentPricing(
	db: DbClient,
	planVersionId: string,
): Promise<PlanAgentPricing> {
	const plans = coreTable(db, schemaBillingPlanVersions);
	const [row] = await db
		.select({ metadata: plans.metadata })
		.from(plans)
		.where(eq(plans.id, planVersionId))
		.limit(1);
	const metadata = row?.metadata ?? {};
	const pricing = isRecord(metadata.pricing) ? metadata.pricing : {};
	const volume = isRecord(pricing.activeAgentVolume)
		? pricing.activeAgentVolume
		: null;
	const aboveAgents = volume?.aboveAgents;
	const volumeMicros = positiveMicros(volume?.micros);
	return {
		activeAgentMicros: positiveMicros(pricing.activeAgentMicros),
		activeAgentVolume:
			Number.isInteger(aboveAgents) &&
			(aboveAgents as number) >= 0 &&
			volumeMicros > 0
				? { aboveAgents: aboveAgents as number, micros: volumeMicros }
				: null,
	};
}

/** The period's agent charge: flat price, with the volume tier when it applies. */
export function activeAgentsAmountMicros(
	activeCount: number,
	pricing: PlanAgentPricing,
): number {
	const { activeAgentMicros, activeAgentVolume } = pricing;
	if (!activeAgentVolume || activeCount <= activeAgentVolume.aboveAgents)
		return activeCount * activeAgentMicros;
	return (
		activeAgentVolume.aboveAgents * activeAgentMicros +
		(activeCount - activeAgentVolume.aboveAgents) * activeAgentVolume.micros
	);
}
