import { ModelCatalogConfigSchema } from "@tedix/api-contract/schemas/model-catalog-config";
import {
	RUNNER_RULES_SLUG,
	RunnerRulesSchema,
} from "@tedix/api-contract/schemas/runner-rules";
import {
	TOOL_GATEWAY_DEFINITION_KEY,
	TOOL_GATEWAY_POLICY_SLUG,
	ToolGatewayPolicySchema,
} from "@tedix/api-contract/schemas/tool-gateway";
import { type BaseContext, createError, ErrorCodes } from "../orpc";

const PublishableModelCatalogSchema = ModelCatalogConfigSchema.refine(
	(catalog) => catalog.entries.length > 0,
	{ path: ["entries"], message: "At least one model is required" },
);

/**
 * The model catalog fails closed: one invalid entry stops every model call
 * (20 Nov 2026, a Workers AI entry with image input). Refuse it at publish.
 */
export function assertValidModelCatalog(
	slug: string,
	definition: unknown,
): void {
	if (slug !== "model-catalog" || definition === undefined) return;
	const parsed = PublishableModelCatalogSchema.safeParse(
		(definition as { modelCatalog?: unknown } | null)?.modelCatalog,
	);
	if (parsed.success) return;
	const issue = parsed.error.issues[0];
	throw createError(
		ErrorCodes.BAD_REQUEST,
		`Model catalog is invalid at modelCatalog.${issue?.path.join(".") ?? ""}: ${issue?.message ?? "invalid"}`,
	);
}

/**
 * Every local runner in every organization reads the runner rules before it
 * starts Work, and that read leaves no usage trace. Without a valid published
 * pack no runner admits anything, so it cannot be archived or emptied.
 */
export function assertRunnerRulesStayPublished(
	pack: { scope: string; slug: string } | null | undefined,
	change: { definition?: unknown; status?: string | null },
): void {
	if (pack?.scope !== "system" || pack.slug !== RUNNER_RULES_SLUG) return;
	if (change.status != null && change.status !== "active")
		throw createError(
			ErrorCodes.CONFLICT,
			"The runner rules are read by every local runner in every organization before it starts Work, so they cannot be archived or switched off. Publish a new version with the text you want instead.",
			{ code: "RUNNER_RULES_IN_USE" },
		);
	if (change.definition === undefined) return;
	const parsed = RunnerRulesSchema.safeParse(
		(change.definition as { runnerRules?: unknown } | null)?.runnerRules,
	);
	if (!parsed.success)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`Runner rules are invalid at runnerRules.${parsed.error.issues[0]?.path.join(".") ?? ""}: ${parsed.error.issues[0]?.message ?? "invalid"}. Every runner stops admitting Work without them.`,
		);
}

/**
 * Organization model routes are set up as gateways on Settings > Providers.
 * No run reads a `model-routes` policy pack, so saving one would be silently
 * ignored; refuse it instead.
 */
export function assertNoModelRoutesPolicyPack(
	pack: { slug?: string | null } | null | undefined,
	definition: unknown,
): void {
	if (pack?.slug !== "model-routes" || definition === undefined) return;
	throw createError(
		ErrorCodes.BAD_REQUEST,
		"Model routes policy packs are no longer used. Set up your organization's model endpoint under Settings > Providers.",
	);
}

/**
 * Organization tool gateway (Work 464d6b8c). On save: an https MCP
 * Streamable HTTP endpoint and a credential reference only (the schema's
 * credentialRef grammar — never a key value). The call-time checks are
 * re-run on every call; a broken override stops the call, never a silent
 * platform fallback.
 */
export async function assertValidToolGatewayPolicy(
	_db: BaseContext["db"],
	pack: { scope?: string | null; slug?: string | null } | null | undefined,
	definition: unknown,
): Promise<void> {
	if (pack?.slug !== TOOL_GATEWAY_POLICY_SLUG || definition === undefined)
		return;
	const parsed = ToolGatewayPolicySchema.safeParse(
		(definition as Record<string, unknown> | null | undefined)?.[
			TOOL_GATEWAY_DEFINITION_KEY
		],
	);
	if (!parsed.success) {
		const issue = parsed.error.issues[0];
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`Tool gateway is invalid at ${TOOL_GATEWAY_DEFINITION_KEY}.${issue?.path.join(".") ?? ""}: ${issue?.message ?? "invalid"}`,
		);
	}
	let protocol: string;
	try {
		protocol = new URL(parsed.data.endpoint).protocol;
	} catch {
		protocol = "";
	}
	if (protocol !== "https:")
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`Tool gateway is invalid at ${TOOL_GATEWAY_DEFINITION_KEY}.endpoint: must use an https endpoint`,
		);
}
