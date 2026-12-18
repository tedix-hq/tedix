import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { getByPath } from "./handlers/path-utils";
import { validateUrl } from "@tedix/ssrf-guard";
import { auditConnectionAccountUse } from "./connection-account-audit";

import { redactDelegationResponse } from "./embedded-host-delegation";
import { parseExternalResponse } from "./handler-external-request";
import type { ExternalTransportTarget } from "./external-transport-target";
import { attachExternalSourceProvenance } from "./external-transport-validation";
import type { ToolExecutionContext, RpcToolResult } from "./handler-types";
import type { ConnectionCredentialReceipt } from "./types";

export async function mapExternalTransportResponse(
	response: Response,
	url: string,
	{ delegation, selectedCredential }: ExternalTransportTarget,
	ctx: ToolExecutionContext<ToolConfig>,
	config: ToolConfig,
	isDev: boolean,
	credentialReceipt: ConnectionCredentialReceipt | undefined,
): Promise<RpcToolResult> {
	const status = response.status;
	if (selectedCredential)
		await auditConnectionAccountUse(
			ctx,
			selectedCredential,
			new URL(url).hostname,
			status,
		);

	// Block redirects — prevents SSRF via open redirect
	if (status >= 300 && status < 400) {
		await response.body?.cancel().catch(() => {});
		const location = response.headers.get("Location");
		if (location) {
			const redirectError = validateUrl(location, { allowHttp: isDev });
			if (redirectError) {
				return {
					data: {
						error: `Redirect blocked by SSRF protection: ${redirectError}`,
					},
					status: 502,
				};
			}
		}
		return {
			data: {
				error: `External API returned redirect (${status}) — not followed for security`,
			},
			status: 502,
		};
	}

	if (isDev) {
		console.log(`[external-handler] ${url} → ${status}`);
	}

	let data = await parseExternalResponse(response, config);
	if (delegation) data = redactDelegationResponse(data, delegation.token);

	if (isDev && status >= 400) {
		console.log(`[external-handler] Error response from ${url}:`, data);
	}

	// Extract via responsePath
	if (config.responsePath && data != null && typeof data === "object") {
		data = getByPath(data, config.responsePath) ?? data;
	}
	if (status < 400) {
		data = attachExternalSourceProvenance(data, url, ctx, config);
	}

	return {
		data,
		status,
		...(credentialReceipt ? { credentialReceipt } : {}),
	};
}
