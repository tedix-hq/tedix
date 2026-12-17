import * as z from "zod";
import { Sha256HexSchema } from "./common";

export const OsBlueprintStatusSchema = z.enum([
	"draft",
	"published",
	"archived",
]);

// =============================================================================
// FORK LINEAGE — origin identity that survives an unreachable source org
// =============================================================================

/** How a fork crossed the organization boundary. */
export const OsBlueprintForkChannelSchema = z.enum(["gallery", "export"]);
export type OsBlueprintForkChannel = z.infer<
	typeof OsBlueprintForkChannelSchema
>;

/**
 * One ancestor in a blueprint's fork chain: everything needed to NAME the
 * origin without a live read of the organization that authored it.
 *
 * `organizationId` and `organizationName` are the source's own identity as it
 * stood when the fork was taken — a display name is not stable across renames
 * and an id is not human-readable, so both are recorded and neither is
 * resolved later. `definitionSha256` is the content digest of the exact
 * definition that was forked (canonical JSON of the PARSED definition), which
 * is what makes an ancestor identifiable when its blueprint row is gone.
 *
 * This entry is strictly identity and provenance. It carries no principal id,
 * no requirements, and no definition body — the definition it names is stored
 * on the fork's own revision.
 */
export const OsBlueprintLineageEntrySchema = z
	.object({
		organizationId: z
			.string()
			.min(1)
			.max(200)
			.describe("The organization that owned the forked blueprint"),
		organizationName: z
			.string()
			.min(1)
			.max(200)
			.nullable()
			.describe(
				"That organization's display name when the fork was taken; null when the fork path could not read one",
			),
		blueprintId: z.string().uuid(),
		blueprintName: z.string().min(1).max(200),
		revisionId: z.string().uuid(),
		revision: z.number().int().positive(),
		definitionSha256: Sha256HexSchema.describe(
			"Digest of the canonical JSON of the forked revision's parsed definition",
		),
		forkedAt: z.string(),
		via: OsBlueprintForkChannelSchema,
		attested: z
			.boolean()
			.describe(
				"Whether the PLATFORM verified this ancestor, or the importer merely asserted it. True only for a gallery fork, where the server read the source rows itself. An `export` envelope is caller-supplied: its digest proves the envelope is self-consistent, NOT that the named organization ever published that revision — a tenant can name any org and any real ids. Never read an unattested entry as proof of origin.",
			),
	})
	.strict();
export type OsBlueprintLineageEntry = z.infer<
	typeof OsBlueprintLineageEntrySchema
>;

/** Deepest ancestry a lineage chain carries; older ancestors are dropped and flagged. */
export const OS_BLUEPRINT_LINEAGE_DEPTH = 20;

/**
 * A blueprint's fork ancestry, nearest ancestor first (`chain[0]` is the
 * blueprint this one was forked FROM). Recorded only by the fork paths — a
 * gallery import and an export/import round trip — never by `blueprints.revise`,
 * so it cannot be forged by a caller-supplied definition.
 */
export const OsBlueprintLineageSchema = z
	.object({
		version: z.literal(1),
		chain: z
			.array(OsBlueprintLineageEntrySchema)
			.min(1)
			.max(OS_BLUEPRINT_LINEAGE_DEPTH),
		truncated: z
			.boolean()
			.describe(
				`True when ancestry older than the ${OS_BLUEPRINT_LINEAGE_DEPTH}-entry cap was dropped`,
			),
	})
	.strict();
export type OsBlueprintLineage = z.infer<typeof OsBlueprintLineageSchema>;

export type OsBlueprintStatus = z.infer<typeof OsBlueprintStatusSchema>;
