import { type ServerContext } from "./server-context";
import { type CodeModeExecutionRefs } from "./codemode-execution";
import {
	insufficientScopeChallenge,
	isGrantablePermissionScope,
	MCP_WWW_AUTHENTICATE_META_KEY,
} from "./scope-challenge";
import { CREDENTIAL_MISSING_META_KEY } from "@tedix/mcp-shared/tool-result";
import {
	attachCodeModeReadObservations,
	CODE_MODE_RECEIPT_META_KEY,
} from "./codemode-results";

export function codeModeFailureResults(
	serverCtx: ServerContext,
	executionRefs: CodeModeExecutionRefs,
	executionId: string,
) {
	// This receipt comes from the trusted dispatch gate, never sandbox text.
	// Only an untouched program may be replayed by the host after OAuth.
	const authorizationFailure = () => {
		const denial = executionRefs.authorizationDenial;
		if (!denial) return undefined;
		// The challenge can trigger a replay of the entire program, so omit
		// it after earlier calls may have caused side effects. Keep the
		// missing permission in the text and receipts for manual recovery.
		// Internal gate labels are not grantable permissions.
		const grantableMissing = denial.missingScopes.filter(
			isGrantablePermissionScope,
		);
		const replaySafe =
			executionRefs.rpcCallCount === 0 &&
			executionRefs.replayUnsafeBuiltinCalls === 0;
		const failure = {
			...denial.failure,
			hint: replaySafe
				? denial.failure.hint
				: `Review the execution receipts before retrying this program. ${denial.failure.hint}`,
		};
		return attachCodeModeReadObservations(
			{
				isError: true,
				content: [
					{
						type: "text" as const,
						text: `${failure.message} ${failure.hint}`,
					},
				],
				structuredContent: {
					executionId,
					...failure,
					requiredScopes: denial.requiredScopes,
					missingScopes: denial.missingScopes,
					toolReceipts: executionRefs.toolReceipts,
					dispatchedCalls: executionRefs.rpcCallCount,
					replayUnsafeBuiltinCalls: executionRefs.replayUnsafeBuiltinCalls,
				},
				...(grantableMissing.length > 0 &&
				replaySafe &&
				failure.error !== "delegated_work_tool_denied"
					? {
							_meta: {
								[MCP_WWW_AUTHENTICATE_META_KEY]: [
									insufficientScopeChallenge({
										heldScopes: serverCtx.callerIdentity?.scopes ?? [],
										missingScopes: grantableMissing,
										errorDescription: "Additional Tedix access is required.",
									}),
								],
							},
						}
					: {}),
			},
			executionRefs.readObservations,
			executionRefs.collectionReads,
		);
	};
	const compactReceiptMeta = () => {
		const { toolReceipts, credentialReceipts = [] } = executionRefs;
		if (
			!credentialReceipts.length &&
			(!toolReceipts.length ||
				toolReceipts.some((receipt) => !receipt.readOnly))
		)
			return {};
		const credentials = credentialReceipts.slice(0, 100);
		return {
			[CODE_MODE_RECEIPT_META_KEY]: {
				executionId,
				...(credentials.length ? { credentials } : {}),
				...(credentialReceipts.length > credentials.length
					? {
							credentialsOmitted:
								credentialReceipts.length - credentials.length,
						}
					: {}),
			},
		};
	};
	const failureMetadata = () => {
		const meta = {
			...compactReceiptMeta(),
			...(executionRefs.toolReceipts.length > 0 &&
			executionRefs.credentialMissingCalls === executionRefs.toolReceipts.length
				? { [CREDENTIAL_MISSING_META_KEY]: true }
				: {}),
		};
		return Object.keys(meta).length ? { _meta: meta } : {};
	};
	const secretEgressFailure = () => {
		const detail = executionRefs.secretEgressError;
		if (!detail) return undefined;
		const errorMeta = {
			...(detail.code ? { code: detail.code } : {}),
			...(detail.status !== undefined ? { status: detail.status } : {}),
			...(detail.retryable !== undefined
				? { retryable: detail.retryable }
				: {}),
		};
		return attachCodeModeReadObservations(
			{
				content: [
					{
						type: "text" as const,
						text: `Execution error: ${detail.message}`,
					},
				],
				isError: true,
				structuredContent: {
					executionId,
					error: detail.message,
					...errorMeta,
				},
				...(Object.keys(errorMeta).length > 0
					? { _meta: { "tedix/error": errorMeta } }
					: {}),
			},
			executionRefs.readObservations,
			executionRefs.collectionReads,
		);
	};

	return {
		authorizationFailure,
		compactReceiptMeta,
		failureMetadata,
		secretEgressFailure,
	};
}
