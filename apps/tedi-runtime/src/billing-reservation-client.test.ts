import {
	RuntimeEntitlementDenialCodeSchema,
	runtimeInferenceDenialMessage,
} from "@tedix/api-contract/schemas/runtime-entitlements";
import { privateInferenceOriginGuard } from "./runtime-inference-origin";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import { verifyRuntimeInferenceOrigin } from "@tedix/auth/runtime-inference-origin";
import {
	decodeAiGatewayAttribution,
	encodeAiGatewayAttribution,
} from "@tedix/api-contract/schemas/ai-gateway-attribution";
import {
	applyAuthorizedInferenceAttribution,
	authorizeInferenceEntitlement,
} from "./billing-reservation-client";
import {
	BillingAdmissionError,
	billingPolicyDeniedWorkflowResult,
	isBillingPolicyDeniedWorkflowResult,
} from "./billing-policy-denial";
import { aigMetadataRecord, azureGatewayFetch } from "./llm";

const SECRET = "fixture-signing-secret";
const execution = {
	provider: "workers-ai",
	requestModel: "@cf/test",
	gatewayAccountId: "account",
	gatewayId: "gateway",
	transportKind: "workers-ai-binding",
	apiKind: "workers-ai-chat",
	providerResource: null,
	providerOrigin: null,
	deployment: null,
} as const;
const admission = {
	allowed: true,
	settlementMode: "disabled",
	attributionVersion: 3,
	executionId: "12345678-1234-4123-8123-123456789abc",
	sendBefore: "2099-01-01T00:00:00.000Z",
	reservationId: null,
	expiresAt: null,
	estimatedCredits: null,
} as const;
const managedAdmission = {
	...admission,
	settlementMode: "managed",
	reservationId: "fictional-reservation",
	expiresAt: admission.sendBefore,
	estimatedCredits: 0,
} as const;

// Scripted fixture assertion; this is not evidence of a production Durable Object.
function fixtureOriginGuard(orgId: string) {
	const owner = { orgId, tediId: "fixture-tedi", objectId: "a".repeat(64) };
	return privateInferenceOriginGuard(
		{
			kind: "unselected_native",
			root: {
				owner,
				objectName: "fixture-root",
				className: "AgentTediDO",
				path: [],
				generation: 0,
			},
			selected: {
				owner,
				className: "AgentTediDO",
				identityName: "fixture-root",
				facetName: null,
				path: [],
				generation: 0,
			},
			configurationHash: "b".repeat(64),
		},
		() => {},
	);
}

type AuthorizeInput = Parameters<typeof authorizeInferenceEntitlement>[1];

/** Admit one inference for org-1 against a scripted API_SERVICE. */
function authorize(
	api: (request: Request) => Response | Promise<Response>,
	options: Partial<AuthorizeInput> & { mode?: string | undefined } = {},
) {
	const { mode, ...input } = { mode: "disabled", ...options };
	const metadata = input.metadata ?? { orgId: "org-1", tediId: "fixture-tedi" };
	return authorizeInferenceEntitlement(
		{
			SECRETS_MASTER_KEY: SECRET,
			TEDIX_BILLING_SETTLEMENT_MODE: mode,
			API_SERVICE: {
				fetch: async (request: RequestInfo | URL, init?: RequestInit) =>
					api(new Request(request, init)),
			} as unknown as Fetcher,
		},
		{
			execution,
			body: "{}",
			beforeDispatch: fixtureOriginGuard(metadata.orgId!),
			...input,
			metadata,
		},
	);
}

/** The signed request body of an admission call. */
async function sentRequest(request: Request) {
	const envelope = (await request.json()) as {
		json?: Record<string, unknown>;
	};
	return (envelope.json ?? envelope) as Record<string, any>;
}

await assert.rejects(
	authorize(
		() => {
			throw new Error("must not call API without explicit mode");
		},
		{ mode: undefined },
	),
	/TEDIX_BILLING_SETTLEMENT_MODE/,
);

// A failed admission RPC (a D1 blip behind the API) must read as transient to
// Pi's own retry, or one blip ends the turn with no retry at all.
const admissionOutage = await authorize(() => {
	throw new Error("Billing database temporarily unavailable");
}).then(
	() => null,
	(error: unknown) => error,
);
assert.ok(admissionOutage instanceof BillingAdmissionError);
assert.equal(admissionOutage.code, "billing_service_error");
assert.equal(
	isRetryableAssistantError({
		stopReason: "error",
		errorMessage: admissionOutage.message,
	} as AssistantMessage),
	true,
	admissionOutage.message,
);

const attributed = applyAuthorizedInferenceAttribution(
	{ orgId: "org-1", source: "os" },
	admission,
);
assert.equal(JSON.parse(attributed.attribution!).v, 3);
const decoded = decodeAiGatewayAttribution(attributed.attribution);
assert.equal(decoded?.executionId, admission.executionId);
assert.equal(decoded?.billingReservationId, undefined);
assert.equal(
	decodeAiGatewayAttribution(
		applyAuthorizedInferenceAttribution(attributed, managedAdmission)
			.attribution,
	)?.billingReservationId,
	"fictional-reservation",
);

// An admission the runtime cannot trust stops before any provider send.
for (const invalid of [
	{ ...admission, attributionVersion: 2 },
	{ ...admission, executionId: undefined },
	{ ...admission, sendBefore: "2000-01-01T00:00:00.000Z" },
	{ ...admission, settlementMode: "external" },
	{ ...admission, reservationId: "unexpected-reservation" },
	{ ...admission, settlementMode: "managed" },
]) {
	await assert.rejects(
		authorize(() => Response.json({ json: invalid })),
		BillingAdmissionError,
	);
}

// Every policy denial, local or serialized across Durable Object RPC, becomes
// a terminal workflow result with the owner's next step.
for (const code of RuntimeEntitlementDenialCodeSchema.options) {
	const message = `Inference blocked by billing policy: ${code}`;
	for (const error of [
		new BillingAdmissionError(code, message),
		new Error(message),
		new Error(`remote RPC failure: ${message}`),
		{ message },
	]) {
		const result = billingPolicyDeniedWorkflowResult(error);
		assert.equal(result?.billingCode, code);
		assert.equal(isBillingPolicyDeniedWorkflowResult(result), true);
		if (!code.startsWith("eu_") && code !== "residency_policy_unavailable") {
			assert(result?.text.includes(runtimeInferenceDenialMessage(code)));
			assert(result?.text.includes("/admin/billing"));
		}
	}
}
assert(
	billingPolicyDeniedWorkflowResult(
		new BillingAdmissionError(
			"monthly_credit_limit_reached",
			"Inference blocked by billing policy: monthly_credit_limit_reached — Credits and caps renew on January 1, 2027 (UTC).",
		),
	)?.text.includes("Credits and caps renew on January 1, 2027 (UTC)."),
);
// A residency denial shows the administrator's fix, not billing wording.
const residencyDenial = billingPolicyDeniedWorkflowResult(
	new BillingAdmissionError(
		"eu_provider_credential_required",
		"Inference blocked by billing policy: eu_provider_credential_required — An administrator must add REGIONAL_MODEL_KEY to this organization's encrypted secrets.",
	),
);
assert(
	residencyDenial?.text.includes("administrator must add REGIONAL_MODEL_KEY"),
);
assert(!residencyDenial?.text.includes("billing policy"));

// Service, binding, and response failures stay retryable.
for (const transient of [
	admissionOutage,
	new BillingAdmissionError(
		"billing_service_unavailable",
		"Paid inference requires the API_SERVICE billing binding",
	),
	new BillingAdmissionError(
		"billing_response_invalid",
		"Billing admission returned an invalid response",
	),
	new Error("transient provider reset"),
]) {
	assert.equal(billingPolicyDeniedWorkflowResult(transient), null);
}
assert.equal(
	isBillingPolicyDeniedWorkflowResult({
		text: "not enough",
		stopReason: "billing_policy_denied",
		error: "unknown denial",
		billingCode: "invented_code",
	}),
	false,
);

// The member who started the turn rides in the signed admission request, so
// their credit cap applies; without one only the org and tedi limits apply.
for (const actingUserId of ["user-1", undefined]) {
	let sent: Record<string, any> | undefined;
	await authorize(
		async (request) => {
			sent = await sentRequest(request);
			return Response.json({ json: admission });
		},
		{
			metadata: {
				orgId: "org-1",
				tediId: "fixture-tedi",
				...(actingUserId ? { actingUserId } : {}),
			},
		},
	);
	const { originToken, ...projection } = sent!;
	if (actingUserId) assert.equal(projection.userId, actingUserId);
	else assert.equal(Object.hasOwn(projection, "userId"), false);
	// The member is covered by the origin signature: changing it fails.
	await verifyRuntimeInferenceOrigin({
		secret: SECRET,
		token: originToken,
		request: projection as never,
	});
	await assert.rejects(
		verifyRuntimeInferenceOrigin({
			secret: SECRET,
			token: originToken,
			request: { ...projection, userId: "someone-else" } as never,
		}),
	);
}
// The member never reaches AI Gateway metadata.
assert.deepEqual(aigMetadataRecord({ orgId: "org", actingUserId: "user-1" }), {
	orgId: "org",
});

// The signed billing projection owns the original accepted root; Gateway run
// correlation remains ordinary metadata.
{
	const body = JSON.stringify({ private: "original input" });
	const owner = {
		orgId: "org-1",
		tediId: "fixture-tedi",
		objectId: "a".repeat(64),
	};
	const accepted = {
		owner,
		runId: "original-root-maintenance",
		sessionKey: "session",
		principalId: "principal",
		inputHash: createHash("sha256").update(body).digest("hex"),
		requestHash: "b".repeat(64),
		generation: 1,
	};
	const guard = privateInferenceOriginGuard(
		{
			kind: "accepted_native",
			root: {
				owner,
				objectName: "root",
				className: "AgentTediDO",
				path: [],
				generation: 1,
				accepted,
			},
			selected: {
				owner,
				className: "AgentTediDO",
				identityName: "root",
				facetName: null,
				path: [],
				generation: 1,
				accepted,
			},
			operation: null,
			configurationHash: null,
		},
		() => {},
		body,
	);
	const autoRouting = {
		version: 1 as const,
		modality: "text" as const,
		mode: "restricted" as const,
		allowedProviders: ["workers-ai"],
		allowedModels: ["@cf/example/model"],
	};
	const now = Date.now;
	const time = now();
	let calls = 0;
	let wires = 0;
	Date.now = () => time;
	try {
		const authorized = await authorize(
			async (request) => {
				calls++;
				const raw = await request.clone().text();
				const { originToken, ...sent } = await sentRequest(request);
				assert.equal(sent.runId, "original-root-maintenance");
				const origin = await verifyRuntimeInferenceOrigin({
					secret: SECRET,
					request: sent as never,
					token: originToken,
				});
				assert.equal(origin.kind, "accepted_native");
				assert.deepEqual(sent.execution.autoRouting, autoRouting);
				assert.ok(!raw.includes("original input"));
				return Response.json({
					json: {
						...admission,
						sendBefore: new Date(time + 1_000).toISOString(),
					},
				});
			},
			{
				metadata: {
					orgId: "org-1",
					tediId: "fixture-tedi",
					attribution: encodeAiGatewayAttribution({
						runId: "ordinary-chat-correlation",
						workItemId: "work",
					}),
				},
				execution: {
					...execution,
					requestModel: "cloudflare/auto",
					transportKind: "gateway-https",
					autoRouting,
				},
				body,
				beforeDispatch: guard,
			},
		);
		assert.equal(
			decodeAiGatewayAttribution(authorized.attribution.attribution)?.runId,
			"ordinary-chat-correlation",
		);
		assert.ok(Object.isFrozen(authorized.receipt));
		assert.ok(Object.isFrozen(authorized.execution.autoRouting?.allowedModels));
		// Post-admission expiry: final real transport must enforce this receipt's narrower API window.
		Date.now = () => time + 1_001;
		const transport = azureGatewayFetch(
			{
				AZURE_OPENAI_RESOURCE: "fixture",
				AI_GATEWAY_ACCOUNT_ID: "account",
				AI_GATEWAY_LLM_ID: "gateway",
				AI_GATEWAY_BINDING_PROVIDERS: "azure-openai",
				AI: {
					fetch: async () => {
						wires++;
						return Response.json({});
					},
				},
			} as never,
			authorized.beforeDispatch,
		);
		await assert.rejects(
			transport(
				"https://gateway.ai.cloudflare.com/v1/account/gateway/azure-openai/fixture/openai/v1/responses",
			),
			{ phase: "before_dispatch" },
		);
		assert.equal(calls, 1);
		assert.equal(wires, 0);
	} finally {
		Date.now = now;
	}
}

// An unselected turn bills against its own run, so its credits are
// attributed to it. A `system:` fallback stays runless so unrelated calls
// never share one run.
for (const [correlation, expected] of [
	["fixture-tedi:mcp:ordinary-turn", "fixture-tedi:mcp:ordinary-turn"],
	["system:fixture-tedi:chat", null],
] as const) {
	let sent: unknown = "unsent";
	await authorize(
		async (request) => {
			sent = (await sentRequest(request)).runId;
			return Response.json({ json: admission });
		},
		{
			metadata: {
				orgId: "org-1",
				tediId: "fixture-tedi",
				attribution: encodeAiGatewayAttribution({
					runId: correlation,
					workItemId: "work",
				}),
			},
		},
	);
	assert.equal(sent, expected, correlation);
}

// The admitted regional execution and key replace the requested ones, and the
// key never reaches the recorded receipt or attribution.
{
	const regionalExecution = {
		provider: "azure-openai",
		requestModel: "text-model",
		deployment: "text-model",
		providerResource: "lark-eu",
		providerOrigin: "https://lark-eu.openai.azure.com",
		gatewayAccountId: "account",
		gatewayId: "gateway",
		transportKind: "gateway-https",
		apiKind: "azure-responses",
	} as const;
	const admitted = await authorize(
		() =>
			Response.json({
				json: {
					...admission,
					providerApiKey: "fictional-regional-key",
					providerExecution: regionalExecution,
				},
			}),
		{
			metadata: { orgId: "org_lark", tediId: "fixture-tedi" },
			execution: {
				...regionalExecution,
				providerResource: "lark-global",
				providerOrigin: "https://lark-global.openai.azure.com",
			},
		},
	);
	const headers = new Headers();
	admitted.applyProviderCredential(headers);
	assert.equal(headers.get("api-key"), "fictional-regional-key");
	assert.equal(headers.get("cf-aig-collect-log"), "false");
	assert.equal(
		admitted.execution.providerOrigin,
		regionalExecution.providerOrigin,
	);
	assert(!JSON.stringify(admitted.receipt).includes("fictional-regional-key"));
	assert(
		!JSON.stringify(admitted.attribution).includes("fictional-regional-key"),
	);
}

// A lost admission reply must reuse the signed request, not reserve another inference.
for (const [status, code] of [
	[500, "INTERNAL_SERVER_ERROR"],
	[503, "SERVICE_UNAVAILABLE"],
] as const) {
	const requests: Record<string, unknown>[] = [];
	const authorized = await authorize(
		async (request) => {
			requests.push(await sentRequest(request));
			return requests.length === 1
				? Response.json(
						{ json: { defined: false, code, message: "Database unavailable" } },
						{ status },
					)
				: Response.json({ json: managedAdmission });
		},
		{ mode: "managed" },
	);
	assert.equal(requests.length, 2);
	assert.deepEqual(requests[0], requests[1]);
	assert.equal(typeof requests[0]?.idempotencyKey, "string");
	assert.equal(authorized.receipt.reservationId, "fictional-reservation");
}
// Auth failures are not retried, and a canceled turn never retries.
for (const [status, code, cancel] of [
	[401, "UNAUTHORIZED", false],
	[403, "FORBIDDEN", false],
	[500, "INTERNAL_SERVER_ERROR", true],
	[503, "SERVICE_UNAVAILABLE", true],
] as const) {
	let calls = 0;
	const controller = new AbortController();
	await assert.rejects(
		authorize(
			() => {
				calls++;
				if (cancel) controller.abort(new Error("fictional turn canceled"));
				return Response.json(
					{ json: { defined: false, code, message: "fictional failure" } },
					{ status },
				);
			},
			{ mode: "managed", signal: controller.signal },
		),
		BillingAdmissionError,
	);
	assert.equal(calls, 1);
}
// A policy denial is answered once and classified as terminal.
for (const code of [
	"monthly_credit_limit_reached",
	"residency_policy_unavailable",
] as const) {
	let calls = 0;
	await assert.rejects(
		authorize(
			() => {
				calls++;
				return Response.json({
					json: { allowed: false, code, entitlement: null },
				});
			},
			{ mode: "managed" },
		),
		(error: unknown) =>
			billingPolicyDeniedWorkflowResult(error)?.billingCode === code,
	);
	assert.equal(calls, 1);
}
