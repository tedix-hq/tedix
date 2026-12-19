import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	decorateModernFastPathResult,
	jsonRpcEnvelopeResponse,
	readJsonRpcEnvelope,
	validateModernFastPathRequest,
} from "./json-rpc-envelope";
import { extractCallerIdentity } from "./mcp/caller-identity-headers";
import {
	accountProfileEnabled,
	accountProfileResult,
} from "./mcp/registration/account-profile";
import type { ResolvedApp } from "./resolution-types";

export async function maybeHandleBootstrapFastMcp(
	request: Request,
	resolvedApp: ResolvedApp,
): Promise<Response | null> {
	if (request.method !== "POST") return null;
	const envelope = await readJsonRpcEnvelope(request);
	if (envelope && "error" in envelope) return envelope.error;
	if (!envelope) return null;
	const modernError = validateModernFastPathRequest(request, envelope);
	if (modernError) return modernError;
	const body = envelope.body;
	if (body?.method !== "tools/call") return null;
	const params = isRecord(body.params) ? body.params : {};
	if (
		params.name === "get_profile" &&
		accountProfileEnabled(resolvedApp.metadata?.mcpConfig)
	) {
		return jsonRpcEnvelopeResponse(
			envelope,
			decorateModernFastPathResult(envelope, resolvedApp, {
				resultType: "complete",
				...accountProfileResult(
					extractCallerIdentity(request),
					params.arguments ?? {},
				),
			}),
		);
	}
	// get_info needs the same full authenticated registry as session bootstrap.
	// Its no-loader response is built after selected-org routing and hydration.
	return null;
}
