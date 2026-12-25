import {
	type AcknowledgedDifference,
	applicableAcknowledgements,
	partitionAcknowledgedDifferences,
	renderAcknowledgedDifferences,
} from "./schema-acknowledgements";
import {
	compareSchemaDescriptions,
	renderSchemaDifferences,
	type SchemaDifference,
} from "./schema-comparison";
import { type SchemaDescription } from "./schema-description";

export type LiveDriftOutcome =
	/** A verdict was obtained and the live schema matches exactly. */
	| { verdict: "current"; tableCount: number; indexCount: number }
	/**
	 * A verdict was obtained. Nothing blocks, but named, reviewed differences
	 * were observed. Deliberately NOT `current`: the operator must see the exact
	 * entries rather than an unqualified "matches".
	 */
	| {
			verdict: "acknowledged";
			tableCount: number;
			indexCount: number;
			acknowledged: AcknowledgedDifference[];
			message: string;
	  }
	/** A verdict was obtained and it shows drift. Blocks the deploy. */
	| { verdict: "drift"; message: string; differences: SchemaDifference[] };
export function classifyLiveDrift(
	expected: SchemaDescription,
	actual: SchemaDescription,
): LiveDriftOutcome {
	const differences = compareSchemaDescriptions(expected, actual);
	const { blocking, acknowledged, stale } = partitionAcknowledgedDifferences(
		differences,
		applicableAcknowledgements(expected, actual),
	);

	// A stale entry BLOCKS. If someone genuinely reconciled one of the six, the
	// acknowledgement has to be deleted in the same change — the same exact-match
	// discipline the repo's other reviewed manifests use. Left alone, a list that
	// outlives its subject is indistinguishable from a blanket suppression.
	if (stale.length > 0) {
		return {
			verdict: "drift",
			differences: blocking,
			message:
				`Live D1 schema drift check found ${stale.length} STALE acknowledgement(s): the live ` +
				"schema no longer shows the reviewed difference, so the entry must be removed from " +
				`ACKNOWLEDGED_DIFFERENCES in scripts/schema-acknowledgements.ts:\n${renderAcknowledgedDifferences(stale)}` +
				(blocking.length > 0
					? `\n\nAlso found ${blocking.length} unreviewed difference(s):\n${renderSchemaDifferences(blocking)}`
					: ""),
		};
	}

	if (blocking.length > 0) {
		return {
			verdict: "drift",
			differences: blocking,
			message:
				`Live D1 schema drift check found ${blocking.length} difference(s) ` +
				`between the reviewed migration chain and production:\n${renderSchemaDifferences(blocking)}` +
				(acknowledged.length > 0
					? `\n\n(${acknowledged.length} separately acknowledged difference(s) were also present and are not the cause:\n${renderAcknowledgedDifferences(acknowledged)})`
					: ""),
		};
	}

	if (acknowledged.length > 0) {
		return {
			verdict: "acknowledged",
			tableCount: expected.tables.length,
			indexCount: expected.indexes.length,
			acknowledged,
			message:
				`Live D1 schema does NOT match the reviewed migration chain exactly: ${acknowledged.length} ` +
				`reviewed, acknowledged difference(s) remain (${expected.tables.length} tables, ${expected.indexes.length} indexes compared, nothing unreviewed):\n` +
				`${renderAcknowledgedDifferences(acknowledged)}\n` +
				`why: ${acknowledged[0]?.reason ?? ""}\n` +
				"Each is acknowledged ONLY in this direction — live stricter than declared. Any other " +
				"property on these columns, the opposite direction, and every other column or table " +
				"still blocks. This is NOT a clean bill of health.",
		};
	}

	return {
		verdict: "current",
		tableCount: expected.tables.length,
		indexCount: expected.indexes.length,
	};
}
