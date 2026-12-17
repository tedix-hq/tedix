import * as z from "zod";

/** Append-only core ledgers the event-store pilot may copy, compare and restore. */
export const EventLedgerTableSchema = z.enum([
	"external_agent_workload_token_uses",
	"machine_provider_probe_results",
	"provider_probe_receipts",
	"provider_probe_results",
	"provider_event_deliveries",
	"skill_usage_events",
	"tedi_artifact_contribution_receipts",
	"tedi_cron_executions",
	"tedi_email_events",
]);
export type EventLedgerTable = z.infer<typeof EventLedgerTableSchema>;

const CursorSchema = z.strictObject({
	at: z.string().min(1),
	id: z.string().min(1),
});

const digest = z.string().regex(/^[a-f0-9]{64}$/);

export const EventLedgerParityTotalsSchema = z.strictObject({
	coreRows: z.int().nonnegative(),
	logsRows: z.int().nonnegative(),
	missingInLogs: z.int().nonnegative(),
	missingInCore: z.int().nonnegative(),
	divergentRows: z.int().nonnegative(),
	coreDigest: digest,
	logsDigest: digest,
});
export type EventLedgerParityTotals = z.infer<
	typeof EventLedgerParityTotalsSchema
>;

const scope = {
	table: EventLedgerTableSchema,
	organizationId: z.string().min(1).max(200),
	/** Exclusive UTC day. */
	before: z.iso.date(),
	after: CursorSchema.optional(),
};

export const StageEventLedgerInputSchema = z.discriminatedUnion("action", [
	z.strictObject({ action: z.literal("copy"), ...scope }),
	z.strictObject({
		action: z.literal("parity"),
		...scope,
		carry: EventLedgerParityTotalsSchema.optional(),
	}),
	z.strictObject({
		action: z.literal("restore"),
		...scope,
		dryRun: z.boolean().default(true),
	}),
]);

export const StageEventLedgerOutputSchema = z.discriminatedUnion("action", [
	z.strictObject({
		action: z.literal("copy"),
		verifiedRows: z.int().nonnegative(),
		next: CursorSchema.nullable(),
	}),
	z.strictObject({
		action: z.literal("parity"),
		page: EventLedgerParityTotalsSchema,
		totals: EventLedgerParityTotalsSchema,
		next: CursorSchema.nullable(),
	}),
	z.strictObject({
		action: z.literal("restore"),
		dryRun: z.boolean(),
		restoredRows: z.int().nonnegative(),
		alreadyInCore: z.int().nonnegative(),
		divergentRows: z.int().nonnegative(),
		conflictedRows: z.int().nonnegative(),
		next: CursorSchema.nullable(),
	}),
]);
