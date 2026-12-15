import { findCatalogEntry } from "@tedix/api-contract/schemas/model-catalog";
import { ModelCatalogConfigSchema } from "@tedix/api-contract/schemas/model-catalog-config";
import {
	MODEL_ROUTE_DEFINITION_KEY,
	MODEL_ROUTE_POLICY_SLUG,
	ModelRoutePolicySchema,
} from "@tedix/api-contract/schemas/model-route";
import {
	RUNNER_RULES_SLUG,
	RunnerRulesSchema,
} from "@tedix/api-contract/schemas/runner-rules";
import {
	TOOL_GATEWAY_DEFINITION_KEY,
	TOOL_GATEWAY_POLICY_SLUG,
	ToolGatewayPolicySchema,
} from "@tedix/api-contract/schemas/tool-gateway";
import { getPublishedModelCatalog } from "@tedix/db/queries/model-catalog";
import { type BaseContext, createError, ErrorCodes } from "../orpc";

/**
 * The model catalog fails closed: one invalid entry stops every model call
 * (20 Nov 2026, a Workers AI entry with image input). Refuse it at publish.
 */
export function assertValidModelCatalog(
	slug: string,
	definition: unknown,
): void {
	if (slug !== "model-catalog" || definition === undefined) return;
	const parsed = ModelCatalogConfigSchema.safeParse(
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
 * Organization model routes (Work 2acc5d63). On save: https-only bases,
 * credential references only (the schema's credentialRef grammar — never a
 * key value), a coherent hop chain. A platform (system-scope) publication may
 * map only catalog models; an organization's own routes map whatever its
 * gateway exposes.
 */
export async function assertValidModelRoutePolicy(
	db: BaseContext["db"],
	pack: { scope?: string | null; slug?: string | null } | null | undefined,
	definition: unknown,
): Promise<void> {
	if (pack?.slug !== MODEL_ROUTE_POLICY_SLUG || definition === undefined)
		return;
	const parsed = ModelRoutePolicySchema.safeParse(
		(definition as Record<string, unknown> | null | undefined)?.[
			MODEL_ROUTE_DEFINITION_KEY
		],
	);
	if (!parsed.success) {
		const issue = parsed.error.issues[0];
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`Model routes are invalid at ${MODEL_ROUTE_DEFINITION_KEY}.${issue?.path.join(".") ?? ""}: ${issue?.message ?? "invalid"}`,
		);
	}
	for (const route of parsed.data.routes) {
		let protocol: string;
		try {
			protocol = new URL(route.baseUrl).protocol;
		} catch {
			protocol = "";
		}
		if (protocol !== "https:")
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Model routes are invalid at ${MODEL_ROUTE_DEFINITION_KEY}.routes: route ${route.id} must use an https base URL`,
			);
	}
	if (pack.scope !== "system") return;
	const catalog = await getPublishedModelCatalog(db);
	for (const route of parsed.data.routes) {
		for (const ref of Object.keys(route.models)) {
			if (!findCatalogEntry(ref, catalog.entries))
				throw createError(
					ErrorCodes.BAD_REQUEST,
					`Model routes are invalid at ${MODEL_ROUTE_DEFINITION_KEY}.routes: platform route ${route.id} maps ${ref}, which is not in the model catalog`,
				);
		}
	}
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
