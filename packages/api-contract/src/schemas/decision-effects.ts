import * as z from "zod";

/** Effects that always keep a person in the loop when a decision carries them. */
export const ProtectedEffectSchema = z.enum([
	"data",
	"contract",
	"production",
	"money",
	"consent",
	"message",
	"commitment",
]);

/** Finite adapters reuse each product's authorization and revision fences. */
export const DecisionEffectSchema = z.discriminatedUnion("kind", [
	z.strictObject({
		kind: z.literal("create_owner_task"),
		workItemId: z.uuid(),
		title: z.string().trim().min(1).max(200),
		description: z.string().trim().min(1).max(10000),
	}),
	z.strictObject({
		kind: z.literal("accept_work"),
		workItemId: z.uuid(),
		doneLooksLike: z.string().trim().min(1).max(8000),
	}),
	z.strictObject({ kind: z.literal("complete_work"), workItemId: z.uuid() }),
	z.strictObject({
		kind: z.literal("record_adr"),
		workItemId: z.uuid(),
		commitSha: z.string().regex(/^[a-f0-9]{40}$/),
	}),
	z.strictObject({
		kind: z.literal("record_review"),
		workItemId: z.uuid(),
		outputId: z.uuid(),
		revisionId: z.uuid(),
	}),
	z.strictObject({
		kind: z.literal("file_request"),
		requestId: z.uuid(),
		projectId: z.uuid().nullable(),
		expectedProjectId: z.uuid().nullable(),
	}),
	z.strictObject({
		kind: z.literal("publish_docs"),
		siteId: z.uuid(),
		buildId: z.uuid(),
	}),
	z.strictObject({
		kind: z.literal("delegate_work"),
		workItemId: z.uuid(),
		executor: z.string().trim().min(1).max(40),
		workVersion: z.number().int().positive(),
	}),
	// Answers to a runner that stopped starting a task. Each is fenced on the
	// task version the runner asked about.
	z.strictObject({
		kind: z.literal("restart_work"),
		workItemId: z.uuid(),
		executor: z.enum([
			"codex",
			"claude-code",
			"cursor",
			"antigravity",
			"opencode",
			"devin",
			"tedi",
		]),
		workVersion: z.number().int().positive(),
	}),
	z.strictObject({
		kind: z.literal("cancel_work"),
		workItemId: z.uuid(),
		workVersion: z.number().int().positive(),
	}),
	z.strictObject({
		kind: z.literal("own_work"),
		workItemId: z.uuid(),
		workVersion: z.number().int().positive(),
	}),
	// The owner's answer to a Check that only a person can unblock.
	z.strictObject({
		kind: z.literal("settle_waiting_check"),
		workItemId: z.uuid().describe("The waiting Check"),
		action: z.enum(["accept", "send_back"]),
	}),
	// Raises a spent credit budget; fenced on the limit the card was made for.
	z.strictObject({
		kind: z.literal("raise_budget_limit"),
		envelopeId: z.uuid(),
		expectedLimitMicros: z.number().int().nonnegative(),
		limitMicros: z.number().int().positive(),
	}),
	z.strictObject({
		kind: z.literal("publish_support"),
		ticketId: z.uuid(),
		expectedVersion: z.number().int().positive(),
	}),
]);
