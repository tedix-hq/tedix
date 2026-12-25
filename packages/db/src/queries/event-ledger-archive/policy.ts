import type { EventLedgerTable } from "@tedix/api-contract/schemas/event-ledger-archive";
import type { PgTable } from "drizzle-orm/pg-core";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import * as core from "../../schema-pg/core";
import { skillUsageEvents } from "../../schema/cognitive";
import { tediCronExecutions } from "../../schema/cron-executions";
import { externalAgentWorkloadTokenUses } from "../../schema/external-agent-identity";
import { providerEventDeliveries } from "../../schema/provider-events";
import {
	machineProviderProbeResults,
	providerProbeReceipts,
	providerProbeResults,
} from "../../schema/provider-probe-receipts";
import { tediArtifactContributionReceipts } from "../../schema/tedi-artifacts";
import { tediEmailEvents } from "../../schema/tedi-email";

/** Ownerless system policy naming the one organization the pilot may copy or restore. */
export const EVENT_LEDGER_PILOT_POLICY = "event-ledger-archive-pilot";

export interface EventLedgerSpec {
	/** The core Postgres table that keeps the source rows. */
	core: PgTable;
	/** The SQLite table that holds the copies in LOGS_DB. */
	table: SQLiteTable;
	/** Property keys on both Drizzle tables. */
	organization: string;
	age: string;
	/** Proposed core keep floor in days; the owning area confirms it before any delete. */
	floorDays: number;
	/** Only these values of this column are final and may be copied. */
	terminal?: { column: string; values: readonly string[] };
}

/**
 * Floors: probe and workload rows are inert after expiry, so 30 days covers
 * owner review and the replay guard (`issuer`, `jti`) past token lifetime.
 * Usage, cron, email and contribution receipts keep 90 days for their
 * windowed readers and duplicate guards.
 */
export const EVENT_LEDGER_TABLES: Readonly<
	Record<EventLedgerTable, EventLedgerSpec>
> = Object.freeze({
	external_agent_workload_token_uses: {
		core: core.externalAgentWorkloadTokenUses,
		table: externalAgentWorkloadTokenUses,
		organization: "organizationId",
		age: "tokenExpiresAt",
		floorDays: 30,
	},
	machine_provider_probe_results: {
		core: core.machineProviderProbeResults,
		table: machineProviderProbeResults,
		organization: "organizationId",
		age: "expiresAt",
		floorDays: 30,
	},
	provider_probe_receipts: {
		core: core.providerProbeReceipts,
		table: providerProbeReceipts,
		organization: "organizationId",
		age: "expiresAt",
		floorDays: 30,
	},
	provider_probe_results: {
		core: core.providerProbeResults,
		table: providerProbeResults,
		organization: "organizationId",
		age: "expiresAt",
		floorDays: 30,
	},
	provider_event_deliveries: {
		core: core.providerEventDeliveries,
		table: providerEventDeliveries,
		organization: "organizationId",
		age: "createdAt",
		floorDays: 30,
		terminal: { column: "status", values: ["sent", "discarded"] },
	},
	skill_usage_events: {
		core: core.skillUsageEvents,
		table: skillUsageEvents,
		organization: "organizationId",
		age: "createdAt",
		floorDays: 90,
	},
	tedi_artifact_contribution_receipts: {
		core: core.tediArtifactContributionReceipts,
		table: tediArtifactContributionReceipts,
		organization: "organizationId",
		age: "createdAt",
		floorDays: 90,
	},
	tedi_cron_executions: {
		core: core.tediCronExecutions,
		table: tediCronExecutions,
		organization: "orgId",
		age: "startedAt",
		floorDays: 90,
		terminal: { column: "status", values: ["success", "failure"] },
	},
	tedi_email_events: {
		core: core.tediEmailEvents,
		table: tediEmailEvents,
		organization: "organizationId",
		age: "createdAt",
		floorDays: 90,
	},
});

/** The latest day a copy may use, or null when `before` respects the floor. */
export function eventLedgerCutoffProblem(
	table: EventLedgerTable,
	before: string,
	now: Date,
): string | null {
	const latest = new Date(
		now.getTime() - EVENT_LEDGER_TABLES[table].floorDays * 86_400_000,
	)
		.toISOString()
		.slice(0, 10);
	return before > latest ? `before must be on or before ${latest}` : null;
}
