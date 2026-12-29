import * as z from "zod";
import {
	GATEWAY_HEADER_LIMIT,
	RunnerProviderApiKeySchema,
	RunnerProviderGatewaySchema,
	gatewayHeaderNameSchema,
	workersAiAccountIdError,
} from "./runner-providers";

const enteredSecretSchema = z
	.string()
	.trim()
	.min(1)
	.max(4096)
	.refine((value) => !/[\r\n]/.test(value), "Enter the value on one line");

/**
 * Check a customer AI gateway: list its models, run one call. A saved secret
 * goes only to the address of a saved gateway that already uses it; a new
 * address is tested with the key and header values just entered.
 */
export const testRunnerGatewayInputSchema = z.strictObject({
	gateway: RunnerProviderGatewaySchema,
	/** Model to call for the test; the first listed model when omitted. */
	model: z.string().trim().min(1).max(200).optional(),
	/** Entered key, used instead of the gateway's key secret. */
	key: enteredSecretSchema.optional(),
	/** Entered header values, used instead of the header secrets they name. */
	headers: z
		.record(gatewayHeaderNameSchema, enteredSecretSchema)
		.refine(
			(headers) => Object.keys(headers).length <= GATEWAY_HEADER_LIMIT,
			`At most ${GATEWAY_HEADER_LIMIT} headers`,
		)
		.optional(),
});
/** What a provider test found, in the words the Providers page shows. */
export const providerTestStatusSchema = z.enum([
	"ok",
	"auth_failed",
	"rate_limited",
	"no_credit",
	"unreachable",
	"no_models",
]);
export const verifySavedGatewayResultSchema = z.strictObject({
	status: providerTestStatusSchema,
	modelRef: z.string(),
	listedModelCount: z.number().int().nonnegative(),
	ok: z.boolean(),
	latencyMs: z.number().int().nonnegative(),
});
export const testRunnerGatewayResultSchema = z.strictObject({
	status: providerTestStatusSchema,
	/** Model ids the gateway lists; empty when it has no model list. */
	models: z.array(z.string()).max(500),
	/** Why the list is missing (the admin then adds model ids by hand). */
	modelsError: z.string().max(300).optional(),
	call: z.strictObject({
		ok: z.boolean(),
		model: z.string().nullable(),
		latencyMs: z.number().int().nonnegative(),
		/** The gateway's own words, never the key. */
		error: z.string().max(300).optional(),
	}),
});
/** One live test call with an organization's own key, before it is saved as a provider. */
export const testProviderKeyInputSchema = z.strictObject({
	apiKey: RunnerProviderApiKeySchema.superRefine((key, ctx) => {
		const message = workersAiAccountIdError(key);
		if (message) ctx.addIssue({ code: "custom", path: ["accountId"], message });
	}),
	/** Model to call; a small model of the vendor when omitted. */
	model: z.string().trim().min(1).max(200).optional(),
});
export const testProviderKeyResultSchema = z.strictObject({
	ok: z.boolean(),
	status: providerTestStatusSchema,
	/** Model ids the key can use, where the vendor lists them; empty otherwise. */
	models: z.array(z.string()).max(500),
	model: z.string().nullable(),
	latencyMs: z.number().int().nonnegative(),
	/** The vendor's own words, never the key. */
	error: z.string().max(300).optional(),
	/** The AWS account a Bedrock key belongs to. */
	accountId: z.string().max(64).optional(),
});
export const listProviderKeyModelsInputSchema = z.strictObject({
	providerId: z.string().trim().min(1).max(80),
});
export const listProviderKeyModelsResultSchema = z.strictObject({
	models: z.array(z.string()),
});
const runnerSpendRangeSchema = z.strictObject({
	from: z.iso.datetime({ precision: 3 }),
	to: z.iso.datetime({ precision: 3 }),
	asOf: z.iso.datetime({ precision: 3 }),
});

export const providerKeySpendInputSchema = z
	.strictObject({
		section: z.enum(["providers", "runner", "checks"]).optional(),
		providerId: z.string().min(1).max(200).optional(),
		runnerRange: runnerSpendRangeSchema
			.describe(
				"UTC runner window [from, to), with the original settlement cutoff asOf. Pass it back unchanged from continuation.",
			)
			.optional(),
	})
	.refine(
		({ section, providerId, runnerRange }) =>
			!runnerRange ||
			(section === "runner" &&
				!providerId &&
				runnerRange.from.slice(0, 7) === runnerRange.asOf.slice(0, 7) &&
				runnerRange.from < runnerRange.to &&
				runnerRange.to <= runnerRange.asOf),
		{
			path: ["runnerRange"],
			message: "Expected a runner range within the UTC month ending at asOf.",
		},
	);

/** Estimated spend this month of each own-key provider whose usage Tedix can attribute. */
export const providerKeySpendResultSchema = z.strictObject({
	since: z.iso.datetime(),
	/** Repeat each input here to read a section that exhausted the budget. */
	continuation: z.array(providerKeySpendInputSchema).optional(),
	checks: z.array(
		z.strictObject({
			providerId: z.string(),
			checkedAt: z.iso.datetime(),
			ok: z.boolean(),
		}),
	),
	providers: z.array(
		z.strictObject({
			providerId: z.string(),
			costUsd: z.number().nonnegative(),
			calls: z.number().int().nonnegative(),
			/** Attributed ledger calls with no price, excluded from costUsd. */
			unpricedCalls: z.int().nonnegative().optional(),
			/** Newest recorded successful call; null when none is recorded. */
			lastSuccessAt: z.string().nullable(),
			/** Newest recorded failed call, with the model it asked for. */
			lastErrorAt: z.string().nullable(),
			lastErrorModel: z.string().nullable(),
			/** This month's spend per UTC day (`YYYY-MM-DD`), oldest first. */
			daily: z.array(
				z.strictObject({
					day: z.string(),
					costUsd: z.number().nonnegative(),
					calls: z.int().nonnegative(),
				}),
			),
			/** This month's tokens, calls and spend per model, costliest first. */
			models: z.array(
				z.strictObject({
					model: z.string(),
					tokens: z.int().nonnegative(),
					calls: z.int().nonnegative(),
					costUsd: z.number().nonnegative(),
				}),
			),
		}),
	),
	/** Calls the providers' figures leave out, so a quiet key is not read as an idle one. */
	excludes: z.array(z.string()),
	/** The successfully read runner page. If omitted with a summary, it covers month-to-date. */
	runnerRange: runnerSpendRangeSchema.optional(),
	/**
	 * Bedrock usage of runner Attempts this month, the same Attempt usage
	 * get_agent_usage totals, including calls made with credentials on the
	 * runner's own host that the ledger never sees.
	 */
	runnerBedrock: z
		.strictObject({
			costUsd: z.number().nonnegative(),
			calls: z.int().nonnegative(),
			/** Attempts with no price; their cost is not in costUsd. */
			unpricedCalls: z.int().nonnegative(),
			tokens: z.int().nonnegative(),
			daily: z.array(
				z.strictObject({
					day: z.string(),
					costUsd: z.number().nonnegative(),
					calls: z.int().nonnegative(),
				}),
			),
			models: z.array(
				z.strictObject({
					model: z.string(),
					tokens: z.int().nonnegative(),
					calls: z.int().nonnegative(),
					costUsd: z.number().nonnegative(),
				}),
			),
		})
		.nullable(),
});

export const restoreRunnerProvidersInputSchema = z.strictObject({
	expectedRevision: z.number().int().positive().max(2147483646),
	revision: z.number().int().nonnegative().max(2147483646),
});

/** A runner asks for the credential of the own key or gateway its admitted Attempt was routed to. */
export const issueAttemptProviderCredentialInputSchema = z.strictObject({
	id: z.uuid(),
	attemptId: z.uuid(),
	provider: z
		.string()
		.regex(/^(?:key|gateway)\/[a-z0-9-]+$/)
		.describe(
			"The own-key or gateway provider the Attempt's route names, e.g. key/aws-bedrock or gateway/acme",
		),
	transport: z
		.literal("relay")
		.optional()
		.describe(
			"For a Bedrock key running an Anthropic model: reach it through Tedix's relay as Anthropic Messages, so the key's spend limit applies to every call",
		),
});
/**
 * A credential for one Attempt that expires on its own; the organization's key
 * itself never leaves Tedix. Anthropic, OpenAI, Gemini API, Azure OpenAI and
 * gateways use the relay at `baseUrl` while the Attempt is live, for its
 * routed model and within the provider's spend limit. The relay calls an
 * Azure key's own resource, on the deployment named by the model. A Bedrock
 * key's Anthropic models use the relay when the runner asks for it and answer
 * as Anthropic Messages (vendor `anthropic`). Otherwise Bedrock uses temporary
 * AWS session credentials, which only a key without a spend limit gets.
 */
export const issueAttemptProviderCredentialResultSchema = z.discriminatedUnion(
	"vendor",
	[
		z.strictObject({
			provider: z.string(),
			vendor: z.literal("aws-bedrock"),
			region: z.string(),
			accountId: z.string(),
			accessKeyId: z.string(),
			secretAccessKey: z.string(),
			sessionToken: z.string(),
			expiresAt: z.iso.datetime(),
		}),
		z.strictObject({
			provider: z.string(),
			vendor: z.enum([
				"gateway",
				"anthropic",
				"openai",
				"google",
				"azure-openai",
			]),
			model: z.string(),
			baseUrl: z.url(),
			apiKey: z.string(),
			expiresAt: z.iso.datetime(),
		}),
	],
);
