import type {
	CmsAiSearchAdmission,
	CmsAiSearchAdmissionInput,
	RecordCmsAiSearchUsageInput,
} from "@tedix/api-contract/schemas/retrieval-admission";
import type {
	AuthorizeRuntimeInferenceResponse,
	AuthorizeWorkspaceInferenceInput,
	RecordGatewayUsageInput,
	RecordProviderKeyUsageInput,
	ReleaseInferenceReservationInput,
	ReportEndedCallInput,
} from "@tedix/api-contract/schemas/runtime-entitlements";

// This module is loaded by the Worker entrypoint. Keep runtime imports lazy.
export async function authorizeWorkspaceInference(
	env: CloudflareEnv,
	input: AuthorizeWorkspaceInferenceInput,
): Promise<AuthorizeRuntimeInferenceResponse> {
	const [{ AuthorizeWorkspaceInferenceInputSchema }, { coreDb }] =
		await Promise.all([
			import("@tedix/api-contract/schemas/runtime-entitlements"),
			import("@tedix/db/core-store/scope"),
		]);
	const { authorizeWorkspaceInference } =
		await import("./services/workspace-inference-admission");
	return authorizeWorkspaceInference({
		db: coreDb(env),
		env,
		request: AuthorizeWorkspaceInferenceInputSchema.parse(input),
	});
}

export async function recordGatewayUsage(
	env: CloudflareEnv,
	input: RecordGatewayUsageInput,
): Promise<{ recorded: boolean }> {
	const { RecordGatewayUsageInputSchema } =
		await import("@tedix/api-contract/schemas/runtime-entitlements");
	const { recordGatewayUsage } = await import("./services/gateway-usage");
	return recordGatewayUsage(env, RecordGatewayUsageInputSchema.parse(input));
}

export async function recordProviderKeyUsage(
	env: CloudflareEnv,
	input: RecordProviderKeyUsageInput,
): Promise<{ recorded: boolean }> {
	const [{ RecordProviderKeyUsageInputSchema }, { coreDb }] = await Promise.all(
		[
			import("@tedix/api-contract/schemas/runtime-entitlements"),
			import("@tedix/db/core-store/scope"),
		],
	);
	const { recordProviderKeyUsage } =
		await import("./services/provider-key-usage");
	return recordProviderKeyUsage({
		db: coreDb(env),
		env,
		request: RecordProviderKeyUsageInputSchema.parse(input),
	});
}

export async function reportEndedCall(
	env: CloudflareEnv,
	input: ReportEndedCallInput,
): Promise<{ reported: boolean }> {
	const [{ ReportEndedCallInputSchema }, { coreDb }, { reportEndedCall }] =
		await Promise.all([
			import("@tedix/api-contract/schemas/runtime-entitlements"),
			import("@tedix/db/core-store/scope"),
			import("./services/ended-call-report"),
		]);
	return reportEndedCall({
		db: coreDb(env),
		env,
		request: ReportEndedCallInputSchema.parse(input),
	});
}

export async function admitCmsAiSearch(
	env: CloudflareEnv,
	input: CmsAiSearchAdmissionInput,
): Promise<CmsAiSearchAdmission> {
	const [{ CmsAiSearchAdmissionInputSchema }, { coreDb }, { getCmsSiteById }] =
		await Promise.all([
			import("@tedix/api-contract/schemas/retrieval-admission"),
			import("@tedix/db/core-store/scope"),
			import("@tedix/db/queries/cms-sites/records"),
		]);
	const request = CmsAiSearchAdmissionInputSchema.parse(input);
	const site = await getCmsSiteById(coreDb(env), request.siteId);
	if (!site?.organizationId)
		throw new Error(
			"AI Search needs the CMS site's organization. No model request was sent.",
		);
	const { admitRetrievalCall, retrievalTokenEstimate } =
		await import("./services/retrieval-model-admission");
	const { AI_SEARCH_EMBEDDING_MODEL } =
		await import("@tedix/api-contract/schemas/retrieval-models");
	const surface =
		request.operation === "index"
			? "cms_ai_search_index"
			: "cms_ai_search_query";
	const admission = await admitRetrievalCall(env, {
		organizationId: site.organizationId,
		surface,
		model: AI_SEARCH_EMBEDDING_MODEL,
		inputTokens: retrievalTokenEstimate(request.inputCharacters),
		tedixAccountOnly: true,
	});
	return {
		organizationId: admission.organizationId,
		surface,
		model: admission.model,
		payer: "tedix",
		executionId: admission.executionId,
		billingReservationId: admission.billingReservationId,
	};
}

export async function recordCmsAiSearchUsage(
	env: CloudflareEnv,
	input: RecordCmsAiSearchUsageInput,
): Promise<void> {
	const [{ RecordCmsAiSearchUsageInputSchema }, { coreDb }] = await Promise.all(
		[
			import("@tedix/api-contract/schemas/retrieval-admission"),
			import("@tedix/db/core-store/scope"),
		],
	);
	const request = RecordCmsAiSearchUsageInputSchema.parse(input);
	const { recordRetrievalUsage, retrievalTokenEstimate } =
		await import("./services/retrieval-model-admission");
	await recordRetrievalUsage(
		coreDb(env),
		env,
		{ ...request.admission, ownKey: null },
		{
			sent: request.sent,
			inputTokens: retrievalTokenEstimate(request.inputCharacters),
			callDurationMs: request.callDurationMs,
		},
	);
}

export async function releaseInferenceReservation(
	env: CloudflareEnv,
	input: ReleaseInferenceReservationInput,
): Promise<{ released: boolean }> {
	const { ReleaseInferenceReservationInputSchema } =
		await import("@tedix/api-contract/schemas/runtime-entitlements");
	const { releaseInferenceReservation } =
		await import("./services/workspace-inference-admission");
	return releaseInferenceReservation({
		wallet: (await import("./lib/wallet-rpc")).walletRpc(env),
		request: ReleaseInferenceReservationInputSchema.parse(input),
	});
}
