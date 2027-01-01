import { isRecord } from "@tedix/api-contract/utils/is-record";
import { structuredUiResultProjection } from "@tedix/mcp-shared/mcp-app-render-projection";
import { X402_PAYMENT_RESPONSE_META_KEY } from "@tedix/mcp-shared/payment";
import {
	READ_COLLECTION_META_KEY,
	READ_COLLECTIONS_META_KEY,
	READ_OBSERVATION_META_KEY,
	READ_OBSERVATIONS_META_KEY,
} from "@tedix/mcp-shared/read-observation-receipt";
import { structuredResultIdentity } from "@tedix/mcp-shared/result-identity";
import {
	CMS_DRAFT_PREVIEW_META_KEY,
	CREDENTIAL_MISSING_META_KEY,
	CODE_MODE_RECEIPT_META_KEY,
} from "@tedix/mcp-shared/tool-result";
import { boundCodeModeLogs } from "@tedix/tedi-codemode-core/bounded-result";
import type { StatelessCodeModeRunResult } from "@tedix/tedi-codemode-core/run-stateless-code";
import type { CodeModeExecutionRefs } from "./codemode-execution";
import {
	codeModeCompactReceiptMeta,
	summarizeCodeModeReceipts,
} from "./codemode-register-receipts";
import {
	codeModeResultOwner,
	createCodeModeResultStore,
} from "./codemode-result-store";
import {
	CONNECTED_CREDENTIAL_META_KEY,
	codeModeCollectionReadMeta,
	codeModeReadObservationMeta,
	codeModeResultMeta,
	type resolveCodeModeResultBudget,
	serializeCodeModeResult,
	shapeCodeModeResultWithHandle,
} from "./codemode-results";
import type { createCodeModeExecutionTelemetry } from "./codemode-telemetry";
import type { ServerContext } from "./server-context";

export async function buildRegisteredCodeModeResult({
	serverCtx,
	executionRefs,
	executionId,
	result,
	resultTruncationOptions,
	emitExecTelemetry,
}: {
	serverCtx: ServerContext;
	executionRefs: CodeModeExecutionRefs;
	executionId: string;
	result: StatelessCodeModeRunResult;
	resultTruncationOptions: ReturnType<typeof resolveCodeModeResultBudget>;
	emitExecTelemetry: ReturnType<typeof createCodeModeExecutionTelemetry>;
}) {
	const { paymentResponses } = executionRefs;
	// Skill-runtime callers already have a transport byte cap. Model-facing
	// callers have a prompt budget and can page oversized results by handle.
	const modelResult = serverCtx.callerIdentity?.skillRunId
		? serializeCodeModeResult(result.result)
		: await shapeCodeModeResultWithHandle(result.result, {
				store: createCodeModeResultStore(
					serverCtx.env,
					codeModeResultOwner(serverCtx),
				),
				executionId,
				options: resultTruncationOptions,
			});
	const baseIdentity = structuredResultIdentity(result.result);
	const resultIdentity =
		executionRefs.skillWorkflowRunIds.size > 0
			? {
					...(baseIdentity ?? {}),
					skillWorkflowRuns: [...executionRefs.skillWorkflowRunIds],
				}
			: baseIdentity;
	const resultProjection = structuredUiResultProjection(result.result);
	const { completionEvidence, failures, allInnerCallsFailed, actionReceipts } =
		summarizeCodeModeReceipts(executionRefs.toolReceipts);
	const { trusted, untrusted } = executionRefs.trust;
	const output: Record<string, unknown> = {
		executionId,
		// Put failures first so readers see them before a plausible result.
		...(failures.length > 0 ? { partial: true, failures } : {}),
		result: modelResult ?? null,
		...(resultIdentity ? { resultIdentity } : {}),
		...(resultProjection ? { resultProjection } : {}),
		...(completionEvidence ? { completionEvidence } : {}),
		...(untrusted.size || trusted.size
			? { trust: { untrusted: [...untrusted], trusted: [...trusted] } }
			: {}),
		...(actionReceipts.length > 0 ? { actionReceipts } : {}),
	};
	if (result.logs?.length) {
		output.logs = boundCodeModeLogs(result.logs, resultTruncationOptions);
	}
	// Measure the same serialized text the MCP client receives.
	const outputText = JSON.stringify(output);
	emitExecTelemetry(true, undefined, {
		resultChars: outputText.length,
		resultTokensApprox: Math.ceil(outputText.length / 4),
		resultTruncated:
			isRecord(modelResult) &&
			(modelResult.__tedix_truncated === true ||
				modelResult.__tedix_result_handle === true),
	});

	const paymentResponseMeta =
		paymentResponses.length === 0
			? undefined
			: paymentResponses.length === 1
				? paymentResponses[0]
				: { settled: true, payments: paymentResponses };
	const projectedMeta = codeModeResultMeta(result.result) ?? {};
	delete projectedMeta[READ_OBSERVATION_META_KEY];
	delete projectedMeta[READ_OBSERVATIONS_META_KEY];
	delete projectedMeta[READ_COLLECTION_META_KEY];
	delete projectedMeta[READ_COLLECTIONS_META_KEY];
	delete projectedMeta[CREDENTIAL_MISSING_META_KEY];
	delete projectedMeta[CODE_MODE_RECEIPT_META_KEY];
	delete projectedMeta[CONNECTED_CREDENTIAL_META_KEY];
	delete projectedMeta[CMS_DRAFT_PREVIEW_META_KEY];
	const resultMeta = {
		...projectedMeta,
		...codeModeCompactReceiptMeta(executionRefs, executionId),
		...codeModeReadObservationMeta(executionRefs.readObservations),
		...codeModeCollectionReadMeta(executionRefs.collectionReads),
		...(executionRefs.draftPreview && {
			[CMS_DRAFT_PREVIEW_META_KEY]: executionRefs.draftPreview,
		}),
		...(paymentResponseMeta
			? { [X402_PAYMENT_RESPONSE_META_KEY]: paymentResponseMeta }
			: {}),
	};

	// Keep the serialized JSON for MCP clients that only read `content`.
	return {
		content: [{ type: "text" as const, text: outputText }],
		structuredContent: output,
		...(allInnerCallsFailed ? { isError: true } : {}),
		...(Object.keys(resultMeta).length > 0 ? { _meta: resultMeta } : {}),
	};
}
