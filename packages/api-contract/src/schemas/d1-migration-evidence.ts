import * as z from "zod";

const Sha256 = z.string().regex(/^[a-f0-9]{64}$/);

export const D1MigrationEvidenceInputSchema = z.strictObject({
	attemptId: z.uuid(),
});

const Ledger = z.discriminatedUnion("present", [
	z.object({ present: z.literal(false) }),
	z.object({
		present: z.literal(true),
		schema: z.string(),
		rowCount: z.number().int().nonnegative(),
		rowsSha256: Sha256,
	}),
]);

export const D1MigrationEvidenceOutputSchema = z.object({
	evidenceId: z.uuid(),
	policyRevisionId: z.uuid(),
	workItemId: z.uuid(),
	attemptId: z.uuid(),
	actorId: z.uuid(),
	observedAt: z.iso.datetime(),
	ledgers: z.object({
		d1_migrations: Ledger,
		tedix_drizzle_migrations: Ledger,
	}),
	archive: z.object({
		sourceEvidenceId: z.uuid(),
		jurisdiction: z.literal("eu"),
		sha256: Sha256,
		expectedSha256: Sha256,
	}),
});
