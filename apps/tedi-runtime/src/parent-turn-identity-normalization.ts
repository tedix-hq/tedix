import { encodeAiGatewayAttribution } from "@tedix/api-contract/schemas/ai-gateway-attribution";
import { hashAnalyticsLabel } from "@tedix/api-contract/schemas/facet-turn-analytics";
import {
	type BrowserHostnamePolicy,
	BrowserHostnamePolicySchema,
} from "@tedix/api-contract/schemas/tedi-browser-policy";
import {
	type TediBudgets,
	TediBudgetsSchema,
	type ToolPolicy,
	ToolPolicySchema,
} from "@tedix/api-contract/schemas/tedi-config";
import {
	type WebSearchPolicy,
	WebSearchPolicySchema,
} from "@tedix/api-contract/schemas/web-search";
import { inferenceSource } from "./inference-guardrails";
import type { AigMetadata } from "./llm";
import type { ActiveTurnBinding } from "./runtime-state";
import { resolveTediBudgets } from "./tedi-governance";

export interface ParentTurnIdentityHints {
	slug?: string;
	tediId?: string;
	orgId?: string;
	authSubject?: string;
}

export function readIdentityHints(headers: Headers): ParentTurnIdentityHints {
	return {
		slug: headers.get("X-Tedi-Slug") ?? undefined,
		tediId: headers.get("X-Tedi-Id") ?? undefined,
		orgId: headers.get("X-Tedi-Org-Id") ?? undefined,
		// Set by authenticateAcpUpgrade for authenticated WebSocket upgrades so
		// rationale and audit records can attribute the verified owner.
		authSubject: headers.get("X-Tedi-Auth-Subject") ?? undefined,
	};
}

export interface ParentTurnGovernance {
	budgets: TediBudgets;
	organizationBrowserEgress?: BrowserHostnamePolicy;
	organizationWebSearch?: WebSearchPolicy;
	poppyAgentEnabled?: boolean;
	toolPolicy: ToolPolicy;
}

export function failClosedGovernance(): ParentTurnGovernance {
	return {
		budgets: { ...TediBudgetsSchema.parse({}), browserBudgetDaily: 0 },
		poppyAgentEnabled: false,
		toolPolicy: {
			...ToolPolicySchema.parse({}),
			browser: "always-approve",
		},
	};
}

function decodeStoredJson(value: unknown): unknown {
	return typeof value === "string" ? JSON.parse(value) : value;
}

export function normalizeParentTurnGovernance(
	row: {
		budgets: unknown;
		organizationMetadata: unknown;
		poppyAgentEnabled: number;
		toolPolicy: unknown;
	} | null,
): ParentTurnGovernance {
	const organizationMetadata = decodeStoredJson(row?.organizationMetadata) as {
		browserEgress?: unknown;
		webSearch?: unknown;
	} | null;
	// Invalid web search config leaves this opt-in off without rejecting other policy.
	const webSearch = WebSearchPolicySchema.safeParse(
		organizationMetadata?.webSearch,
	);
	return {
		budgets: resolveTediBudgets(decodeStoredJson(row?.budgets)),
		organizationBrowserEgress: BrowserHostnamePolicySchema.optional().parse(
			organizationMetadata?.browserEgress,
		),
		organizationWebSearch: webSearch.success ? webSearch.data : undefined,
		poppyAgentEnabled: row?.poppyAgentEnabled === 1,
		toolPolicy: ToolPolicySchema.parse(decodeStoredJson(row?.toolPolicy) ?? {}),
	};
}

export interface TurnAttributionCorrelation {
	runId?: string;
	sessionKey?: string;
	workItemId?: string;
	actingUserId?: string;
}

export function buildParentTurnAigMetadata(
	identity: Pick<AigMetadata, "tediId" | "orgId">,
	candidateBinding: Pick<
		ActiveTurnBinding,
		"runId" | "sessionKey" | "workItemId"
	> | null,
	source?: string,
	correlation?: TurnAttributionCorrelation,
): AigMetadata {
	const purpose = source ?? inferenceSource(correlation?.sessionKey, "chat");
	// Facets pass an immutable run id. Never borrow a mutable parent binding
	// from another concurrent turn merely to fill its work-item field.
	const binding =
		correlation?.runId && candidateBinding?.runId === correlation.runId
			? candidateBinding
			: null;
	const runId =
		correlation?.runId ??
		binding?.runId ??
		`system:${identity.tediId ?? "unknown"}:${purpose}`;
	const sessionKey =
		correlation?.sessionKey ?? binding?.sessionKey ?? `system:${purpose}`;
	const workItemId =
		correlation?.workItemId ?? binding?.workItemId ?? `system:${purpose}`;
	return {
		tediId: identity.tediId,
		orgId: identity.orgId,
		sessionKeyHash: hashAnalyticsLabel(sessionKey),
		source: purpose,
		attribution: encodeAiGatewayAttribution({ runId, workItemId }),
		// Admission-only: member caps follow the person who started the turn.
		...(correlation?.actingUserId
			? { actingUserId: correlation.actingUserId }
			: {}),
	};
}
