import { z } from "zod";
import { pendingBackgroundTasksSchema } from "./t3-connection-types";
import { usageWindow } from "./t3-quota";

const providerId = z
	.string()
	.regex(/^[\w.-]+$/)
	.max(80);
export const id = z
	.string()
	.regex(/^[\w:-]+$/)
	.max(200);
export const runIdSchema = z
	.string()
	.regex(/^(?:[\w:-]|%[\da-fA-F]{2})+$/)
	.max(200);

export const sessionSchema = z.object({
	sessionId: id,
	token: z.string().min(1),
});

export const configSchema = z.object({
	environment: z.object({
		environmentId: id,
		capabilities: z.object({ serverBrowser: z.boolean().optional() }),
	}),
	providers: z.array(
		z.object({
			instanceId: providerId,
			driver: z.string().optional(),
			displayName: z.string().optional(),
			installed: z.boolean(),
			enabled: z.boolean(),
			status: z.string(),
			/** The provider's own CLI version, as T3 detected it. */
			version: z.string().nullish().catch(undefined),
			auth: z
				.object({
					status: z.string(),
					label: z.string().optional(),
					email: z.string().nullish(),
				})
				.optional(),
			versionAdvisory: z
				.object({
					status: z.string(),
					latestVersion: z.string().nullish(),
				})
				.optional()
				.catch(undefined),
			compatibilityAdvisory: z
				.object({
					status: z.string(),
					recommendedVersion: z.string().nullish(),
				})
				.optional()
				.catch(undefined),
			models: z
				.array(z.object({ slug: z.string(), name: z.string().optional() }))
				.optional(),
			usageLimits: z
				.object({
					checkedAt: z.string(),
					windows: z.array(usageWindow),
					zeroSpendCap: z.boolean().optional(),
				})
				.optional(),
		}),
	),
});
export type T3Config = z.infer<typeof configSchema>;

const t3AttemptSchema = z.object({
	id: z.string().max(400),
	runId: runIdSchema.nullish(),
	nativeThreadId: z.string().max(200).nullish().catch(undefined),
	status: z.string().optional(),
});

const t3ProviderTurnSchema = z.object({
	id: z.string().max(400),
	runAttemptId: z.string().max(400).nullish(),
	status: z.string().optional(),
	model: z.string().max(200).nullish(),
	tokenUsage: z
		.object({
			inputTokens: z.number().nonnegative().optional(),
			cachedInputTokens: z.number().nonnegative().optional(),
			cacheCreationTokens: z.number().nonnegative().optional(),
			outputTokens: z.number().nonnegative().optional(),
			reasoningOutputTokens: z.number().nonnegative().optional(),
		})
		.nullish(),
	// Intentionally omits `otherUsage` so cumulative Claude SDK session totals never inflate turn tokens.
	turnTokenUsage: z
		.object({
			inputTokens: z.number().nonnegative().optional(),
			cachedInputTokens: z.number().nonnegative().optional(),
			cacheCreationTokens: z.number().nonnegative().optional(),
			outputTokens: z.number().nonnegative().optional(),
			reasoningTokens: z.number().nonnegative().optional(),
			models: z.array(z.string().max(200)).optional(),
		})
		.nullish(),
});

const t3TurnItemSchema = z.object({
	id: z.string().max(400),
	runId: runIdSchema.nullish(),
	type: z.string().max(120),
	toolName: z.string().max(200).nullish(),
	status: z.string().optional(),
	failure: z
		.object({ message: z.string(), code: z.string().nullish() })
		.nullish()
		.catch(undefined),
});

export const threadSchema = z.object({
	thread: z.object({
		threadId: id,
		link: z.string().optional(),
		status: z.enum([
			"idle",
			"preparing",
			"queued",
			"starting",
			"running",
			"waiting",
			"completed",
			"interrupted",
			"failed",
			"cancelled",
			"rolled_back",
		]),
		latestRunId: runIdSchema.nullable(),
		latestRunStatus: z.string().optional(),
		activeRunId: runIdSchema.nullable(),
		providerInstanceId: providerId,
		model: z.string(),
		worktreePath: z.string().nullable(),
		pendingRequestCount: z.number(),
		pendingBackgroundTasks: pendingBackgroundTasksSchema,
	}),
	messages: z.array(
		z.object({
			role: z.string(),
			runId: runIdSchema.nullable(),
			text: z.string(),
		}),
	),
	attempts: z.array(t3AttemptSchema).optional(),
	providerTurns: z.array(t3ProviderTurnSchema).optional(),
	turnItems: z.array(t3TurnItemSchema).optional(),
	error: z.string().nullable(),
});
export type T3ThreadState = z.infer<typeof threadSchema>;

export const projectionSchema = z.object({
	runs: z.array(z.object({ id: runIdSchema, status: z.string() })).optional(),
	messages: z.array(
		z.object({
			role: z.string(),
			runId: runIdSchema.nullable(),
			text: z.string(),
		}),
	),
	attempts: z.array(t3AttemptSchema).optional(),
	providerTurns: z.array(t3ProviderTurnSchema).optional(),
	turnItems: z.array(t3TurnItemSchema).optional(),
});
