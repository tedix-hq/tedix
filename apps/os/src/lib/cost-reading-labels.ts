import type { CostProvenance } from "@tedix/api-contract/schemas/cost-provenance";

/**
 * The one reading a chip renders.
 *
 * `absent` and `zero` are deliberately separate: `absent` means nothing was
 * recorded, `zero` means rows WERE recorded and they total nothing. Only the
 * second is a fact about spend.
 */
export type CostReading =
	/** The read has not landed. Never a number, not even a placeholder zero. */
	| { kind: "pending" }
	/** The caller may not read this cost. An authorization state, not an outage. */
	| { kind: "refused" }
	/** The read failed. A broken read is not "0 spent". */
	| { kind: "broken"; message: string }
	/** The read landed and there is nothing to attest. */
	| { kind: "absent"; reason: AbsentReason }
	/** Tokens were spent and no price could be resolved. Not $0. */
	| { kind: "unpriced"; tokens: number }
	/** Value held out of totals by ingestion or settlement. Not spend, not zero. */
	| { kind: "quarantined"; tokens: number; costUsd: number | null }
	/** Rows exist and genuinely total nothing. The only honest "$0.00". */
	| { kind: "zero"; provenance: CostProvenance }
	/** A real number, with the label it earned. */
	| {
			kind: "priced";
			costUsd: number;
			tokens: number | null;
			provenance: CostProvenance;
			/**
			 * Why the number is a floor rather than a total, or null when it is
			 * whole. A boolean here was WRONG: it made a ledger dark for three days
			 * render byte-identical to one waiting on the next 15-minute tick,
			 * including the reassuring "not ingested yet" sentence. The chip in the
			 * Canvas header carries no freshness badge beside it, so this field is
			 * the only thing that can tell those apart.
			 */
			partial: CostFloorReason | null;
	  };

/**
 * Why a priced amount understates what was really spent.
 *
 * Kept distinct because the remedies differ: `ingestion_pending` resolves
 * itself within a cron tick, `ingestion_dark` is a P1 the pager is already
 * firing, and `usage_incomplete` is a permanent gap in what the producer
 * reported and will never fill in.
 */
export type CostFloorReason =
	/** Window tail is newer than the last ingestion tick. Resolves on its own. */
	| "ingestion_pending"
	/** Ingestion is behind the staleness ladder but still moving. */
	| "ingestion_lagging"
	/** No row for hours; the pager is firing. The shortfall is unbounded. */
	| "ingestion_dark"
	/** Some contributing records reported no usage at all. Never fills in. */
	| "usage_incomplete";

export type AbsentReason =
	/** No cost row exists for this subject at all. */
	| "no_rows"
	/** Work is newer than the last ingestion tick; cost has not landed yet. */
	| "ingestion_pending"
	/** Ingestion is stale enough that any total understates real spend. */
	| "ingestion_dark"
	/** The subject records effort but no money — its producer emits no dollars. */
	| "not_priced_here"
	/** Cost was self-reported by an executor with no schema, so nothing is parseable. */
	| "unattested"
	/** No join key exists from this record to any cost row. Structural, not empty. */
	| "no_attribution_path";

/** Chip tone. `caution` covers every state that is not a trustworthy number. */
export type CostTone = "known" | "estimate" | "caution" | "unavailable";

export const ABSENT_LABEL: Readonly<Record<AbsentReason, string>> = {
	no_rows: "No cost recorded",
	ingestion_pending: "Cost pending",
	ingestion_dark: "Cost updates delayed",
	not_priced_here: "Cost unavailable",
	unattested: "Cost unconfirmed",
	no_attribution_path: "Cost unknown",
};

export const ABSENT_DETAIL: Readonly<Record<AbsentReason, string>> = {
	no_rows: "No cost has been recorded. This does not mean the work was free.",
	ingestion_pending:
		"Costs update every 15 minutes. This work may be too recent to show yet.",
	ingestion_dark:
		"Cost updates are delayed. The total shown may be lower than the actual spending.",
	not_priced_here:
		"This record tracks work rather than spending. Check the related run for its cost.",
	unattested: "The assistant reported this cost, but it could not be checked.",
	no_attribution_path:
		"This record has no link to a recorded cost. Check the related run for its cost; a missing cost does not mean zero spending.",
};

export const FLOOR_DETAIL: Readonly<Record<CostFloorReason, string>> = {
	ingestion_pending:
		" The tail of this window has not been ingested yet, so this is a floor rather than a total.",
	ingestion_lagging:
		" Cost ingestion is lagging behind its schedule, so this is a floor and understates real spend.",
	ingestion_dark:
		" Cost ingestion is DARK — no row has arrived for hours — so this understates real spend by an unknown amount.",
	usage_incomplete:
		" Some contributing records reported no usage, so this covers only the ones that did.",
};

/**
 * Short provenance word for the chip face. The long form lives in the title
 * attribute so the chip stays scannable without hiding what it means.
 */
export const PROVENANCE_LABEL: Readonly<Record<CostProvenance, string>> = {
	provider_reported: "provider-reported",
	gateway_reported: "gateway-reported",
	pricing_table_estimate: "estimate",
	reviewed_provider_estimate: "reviewed estimate",
	unknown: "unknown basis",
	quarantined: "quarantined",
};
