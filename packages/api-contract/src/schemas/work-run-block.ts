import * as z from "zod";
import { containsCardSecret } from "../utils/card-secrets";

const reason = z
	.string()
	.trim()
	.min(1)
	.max(900)
	.refine(
		(value) => !containsCardSecret(value),
		"Describe the blocker without credentials or one-time codes",
	);

/**
 * Capability names come from model-written results. Fold characters the name
 * cannot hold (slashes, brackets, long dashes, newlines) into spaces and cap the
 * length, so a readable name does not void the whole result.
 */
const capability = z
	.string()
	.overwrite((value) =>
		value
			.replace(/[^a-zA-Z0-9_.: -]+/g, " ")
			.replace(/\s+/g, " ")
			.replace(/^[^a-zA-Z0-9]+/, "")
			.slice(0, 150)
			.trimEnd(),
	)
	.regex(
		/^[a-zA-Z0-9][a-zA-Z0-9_.: -]{0,149}$/,
		"Name the missing capability with letters or digits, for example cloudflare:d1 write",
	);

export const WorkRunBlockSchema = z.union([
	z.strictObject({ kind: z.literal("person"), question: reason }),
	z.strictObject({ kind: z.literal("approval"), proposalId: z.uuid() }),
	z.strictObject({ kind: z.literal("work"), workItemId: z.uuid() }),
	z.strictObject({
		kind: z.literal("deploy"),
		commitSha: z.string().regex(/^[a-f0-9]{40}$/),
		surface: z.string().trim().min(1).max(100).nullable().default(null),
	}),
	z.strictObject({
		kind: z.literal("capability"),
		capability,
	}),
	z.strictObject({ kind: z.literal("done"), evidence: reason }),
]);

export type WorkRunBlock = z.infer<typeof WorkRunBlockSchema>;
