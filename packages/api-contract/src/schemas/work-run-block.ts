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
function capabilityName(value: string) {
	return value
		.replace(/[^a-zA-Z0-9_.: -]+/g, " ")
		.replace(/\s+/g, " ")
		.replace(/^[^a-zA-Z0-9]+/, "")
		.slice(0, 150)
		.trimEnd();
}

/**
 * Keeps the runner's own wording when the name had to be folded, so the
 * waiting message and owner review show what the runner actually wrote.
 * A name with no letters or digits becomes "unnamed capability" with the
 * wording in the note. Wording that looks like a credential is dropped rather
 * than voiding the block.
 */
const capabilityBlock = z
	.strictObject({
		kind: z.literal("capability"),
		capability: z.string(),
		note: z.string().optional(),
	})
	.transform(({ kind, capability, note }) => {
		const folded = capabilityName(capability);
		const wording = (note ?? (folded === capability ? "" : capability)).trim();
		// PostgreSQL JSONB rejects NUL and unpaired surrogates, including a pair split by the cap.
		const original = wording
			.replaceAll("\0", "")
			.replace(/\p{Surrogate}/gu, "")
			.trimStart()
			.slice(0, 900)
			.replace(/\p{Surrogate}$/u, "")
			.trimEnd();
		const name = folded || (wording ? "unnamed capability" : "");
		return {
			kind,
			capability: name,
			...(original && !containsCardSecret(original) ? { note: original } : {}),
		};
	})
	.pipe(
		z.strictObject({
			kind: z.literal("capability"),
			capability: z
				.string()
				.regex(
					/^[a-zA-Z0-9][a-zA-Z0-9_.: -]{0,149}$/,
					"Name the missing capability with letters or digits, for example cloudflare:d1 write",
				),
			note: z.string().optional(),
		}),
	);

/**
 * Ship, including "all", cannot end app release waits. Stable Desktop can
 * also satisfy a Check that explicitly accepts nightly builds.
 */
export const RELEASE_DEPLOY_SURFACES = [
	"desktop",
	"desktop-nightly",
	"cli",
] as const;

export const CORE_COPY_DEPLOY_SURFACE = "core-copy";
export const SHIP_WORKFLOW_DEPLOY_SURFACE = "ship-workflow";
export const SERVING_REVISION_SURFACES = [
	"api",
	"os",
	"mcp",
	"tedi",
	"tedi-runtime",
] as const;

export const WorkRunBlockSchema = z.union([
	z.strictObject({ kind: z.literal("person"), question: reason }),
	z.strictObject({ kind: z.literal("approval"), proposalId: z.uuid() }),
	z.strictObject({ kind: z.literal("work"), workItemId: z.uuid() }),
	z.strictObject({
		kind: z.literal("deploy"),
		commitSha: z.string().regex(/^[a-f0-9]{40}$/),
		surface: z
			.string()
			.trim()
			.toLowerCase()
			.min(1)
			.max(100)
			.nullable()
			.default(null),
	}),
	capabilityBlock,
	z.strictObject({ kind: z.literal("done"), evidence: reason }),
]);

export type WorkRunBlock = z.infer<typeof WorkRunBlockSchema>;
