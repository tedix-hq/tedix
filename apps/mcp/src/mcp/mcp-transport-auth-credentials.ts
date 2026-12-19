import type { SelectedConnectionCredential } from "@tedix/api-contract/schemas/connection-credentials";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import {
	getClientCredentialsCacheKey,
	resolveClientCredentialsToken,
} from "./credential-cache";
import {
	buildCredentialErrorData,
	buildCredentialRecovery,
	credentialFailureStatus,
	type ForwardedConnectionCredential,
} from "./credential-errors";
import { selectedConnectionInstanceId } from "./credential-identity";
import type { fetchConnectionToken } from "./handler-connection-credentials";
import type { RpcToolResult, ToolExecutionContext } from "./handler-types";
import { matchesTenantPolicyCredential } from "./tenant-policy-credential";

type ConnectionAuth = NonNullable<ToolConfig["auth"]>;

interface McpConnectionToken {
	token: string;
	selectedCredential: SelectedConnectionCredential | undefined;
}

export async function resolveMcpConnectionToken(
	ctx: ToolExecutionContext<ToolConfig>,
	auth: ConnectionAuth,
	connectionId: string,
	params: Record<string, unknown>,
	label: string | undefined,
	fetchToken: typeof fetchConnectionToken,
): Promise<RpcToolResult | McpConnectionToken> {
	const scope = auth.credentialScope ?? auth.scope;
	const credentialResult = await fetchToken(
		ctx,
		connectionId,
		scope,
		auth.scopes,
		label,
		auth.credentialPreference,
		params,
	);
	if (credentialResult.token) {
		return {
			token: credentialResult.token,
			selectedCredential: credentialResult.selectedCredential,
		};
	}
	const connectionInstanceId = selectedConnectionInstanceId(ctx);
	return {
		data: buildCredentialErrorData(credentialResult, {
			preference: auth.credentialPreference,
			providerId: connectionId,
			connectionInstanceId,
			scope,
			scopes: auth.scopes,
		}),
		status: credentialFailureStatus(credentialResult),
		...(credentialResult.status === 404
			? { credentialMissing: true as const }
			: {}),
		connectionRecovery: buildCredentialRecovery(credentialResult, {
			providerId: connectionId,
			connectionInstanceId,
			scope: scope ?? "tenant",
			scopes: auth.scopes,
		}),
	};
}

export function forwardMcpConnectionToken(
	headers: Record<string, string>,
	auth: ConnectionAuth,
	headerName: string,
	credential: McpConnectionToken,
): ForwardedConnectionCredential {
	const template = auth.template ?? "Bearer {token}";
	const token =
		auth.encoding === "base64" ? btoa(credential.token) : credential.token;
	headers[headerName] = template.replace("{token}", token);
	return {
		selectedCredential: credential.selectedCredential,
		headerName,
		headerValue: headers[headerName]!,
	};
}

interface McpUpstreamConnectionAuth {
	forwardedCredential: ForwardedConnectionCredential;
	selectedCredential: SelectedConnectionCredential | undefined;
	probeCredential: SelectedConnectionCredential | undefined;
	verifiedPolicyToken: string | undefined;
}

export async function applyMcpUpstreamConnectionAuth(
	headers: Record<string, string>,
	ctx: ToolExecutionContext<ToolConfig>,
	auth: ConnectionAuth,
	connectionId: string,
	params: Record<string, unknown>,
	label: string | undefined,
	fetchToken: typeof fetchConnectionToken,
	isDev: boolean,
): Promise<RpcToolResult | McpUpstreamConnectionAuth> {
	const credential = await resolveMcpConnectionToken(
		ctx,
		auth,
		connectionId,
		params,
		label,
		fetchToken,
	);
	if (!("token" in credential)) return credential;

	const { selectedCredential } = credential;
	let probeCredential: SelectedConnectionCredential | undefined;
	let verifiedPolicyToken: string | undefined;
	const expected = ctx.expectedPolicyCredential;
	if (expected) {
		if (
			!matchesTenantPolicyCredential(
				expected,
				selectedCredential,
				expected.accountRevisionDigest ?? "",
			)
		)
			return {
				status: 403,
				data: {
					error: "Selected account no longer matches the reviewed policy",
				},
			};
		verifiedPolicyToken = credential.token;
	}
	if (ctx.prepareIdentityProbe || ctx.expectedPolicyProbe) {
		if (!selectedCredential)
			return {
				status: 403,
				data: { error: "Verified connection identity unavailable" },
			};
		if (
			(ctx.prepareIdentityProbe?.requireTenantCredential ||
				ctx.expectedPolicyProbe?.requireTenantCredential) &&
			(selectedCredential.scope !== "tenant" ||
				selectedCredential.organizationId !==
					ctx.callerIdentity?.organizationId)
		)
			return {
				status: 403,
				data: {
					error: "Machine identity proof requires an organization credential",
				},
			};
		probeCredential = selectedCredential;
		if (ctx.expectedPolicyProbe) verifiedPolicyToken = credential.token;
	}

	let token = credential.token;
	if (auth.clientCredentials?.tokenUrl) {
		const cacheKey = getClientCredentialsCacheKey(
			ctx.callerIdentity?.tediId ?? ctx.callerIdentity?.organizationId ?? "",
			connectionId,
			auth.clientCredentials.tokenUrl,
			label,
		);
		const result = await resolveClientCredentialsToken(
			token,
			auth.clientCredentials.tokenUrl,
			auth.clientCredentials.grantType ?? "client_credentials",
			cacheKey,
			isDev,
		);
		if (!result.token) {
			return {
				data: {
					error: result.error ?? "Client credentials exchange failed",
				},
				status: 401,
			};
		}
		token = result.token;
	}

	return {
		forwardedCredential: forwardMcpConnectionToken(
			headers,
			auth,
			auth.header ?? "Authorization",
			{ token, selectedCredential },
		),
		selectedCredential,
		probeCredential,
		verifiedPolicyToken,
	};
}
