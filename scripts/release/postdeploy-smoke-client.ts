import { isRecord } from "@tedix/api-contract/utils/is-record";

/** Must equal TEDIX_EXTERNAL_AGENT_WORKLOAD_AUDIENCE in @tedix/auth (tested). */
export const WORKLOAD_AUDIENCE =
	"https://api.tedix.dev/external-agent/session-exchange";
export const WORK_LIST_CALLABLE = "work.list_work_item_cli_rows";
export const SMOKE_SCOPES = [
	"mcp:work.read",
	"mcp:observe.read",
	"mcp:catalog.read",
];
const CALL_TIMEOUT_MS = 30_000;

export type FetchLike = (
	input: string | URL,
	init?: RequestInit,
) => Promise<Response>;

export interface SmokeClient {
	callTool(name: string, args: Record<string, unknown>): Promise<unknown>;
	callToolResult?(
		name: string,
		args: Record<string, unknown>,
	): Promise<unknown>;
	runCode(source: string): Promise<unknown>;
	/** One-row Work list through the CLI's native resolution path. */
	listWork(): Promise<unknown>;
}

/** The job's OIDC assertion for the Tedix workload exchange audience. */
export async function githubWorkloadAssertion(
	env: Record<string, string | undefined>,
	fetchFn: FetchLike = fetch,
): Promise<string> {
	if (!env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN)
		throw new Error(
			"No GitHub Actions OIDC token: the job needs `permissions: id-token: write`",
		);
	const url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
	url.searchParams.set("audience", WORKLOAD_AUDIENCE);
	const response = await fetchFn(url, {
		headers: { Authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
		signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
	});
	const body = (await response.json().catch(() => null)) as {
		value?: unknown;
	} | null;
	if (!response.ok || typeof body?.value !== "string" || !body.value.trim())
		throw new Error(
			`GitHub OIDC token request failed: HTTP ${response.status}`,
		);
	return body.value;
}

export function sessionExchangeBody(options: {
	organizationId: string;
	principalId: string;
	sessionKey: string;
	mcpUrl: string;
}) {
	// Reopening the same session must repeat the same immutable tuple.
	return {
		organizationId: options.organizationId,
		principalId: options.principalId,
		externalSessionKey: options.sessionKey,
		harness: "github-actions",
		harnessVersion: "postdeploy-smoke-1",
		modelProvider: "none",
		modelId: "none",
		modelVersion: "none",
		metadata: { source: "postdeploy-smoke" },
		scopes: SMOKE_SCOPES,
		mcpServerUrl: options.mcpUrl,
		clientName: "tedix postdeploy smoke",
	};
}

/** Exchange the workload assertion for a short-lived gateway credential. */
export async function exchangeWorkloadCredential(
	assertion: string,
	body: ReturnType<typeof sessionExchangeBody>,
	fetchFn: FetchLike = fetch,
): Promise<string> {
	const response = await fetchFn(
		new URL("/external-agents/session", body.mcpServerUrl),
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${assertion}`,
			},
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
		},
	);
	const payload = (await response.json().catch(() => null)) as Record<
		string,
		unknown
	> | null;
	const token = isRecord(payload?.credential)
		? payload.credential.accessToken
		: undefined;
	if (!response.ok || typeof token !== "string" || !token.trim()) {
		const code =
			typeof payload?.code === "string"
				? payload.code
				: typeof payload?.error === "string"
					? payload.error
					: "no credential";
		throw new Error(
			`Workload credential exchange failed: HTTP ${response.status} (${code})`,
		);
	}
	return token;
}

export async function gatewayClient(
	mcpUrl: string,
	organizationId: string,
	token: string,
): Promise<SmokeClient & { close(): Promise<void> }> {
	const { TedixHomeClient } =
		await import("../../packages/cli/src/home-client.ts");
	const { callConfiguredNativeTool } =
		await import("../../packages/cli/src/work-native.ts");
	const client = new TedixHomeClient({
		url: mcpUrl,
		headers: { Authorization: `Bearer ${token}` },
		timeoutMs: CALL_TIMEOUT_MS,
	});
	return {
		callTool: (name, args) => client.callTool(name, args),
		callToolResult: (name, args) =>
			client.rawRequest(
				"tools/call",
				{ name, arguments: args },
				{
					signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
				},
			),
		runCode: (source) => client.runCode(source),
		listWork: () =>
			callConfiguredNativeTool(
				{
					client,
					mcpUrl,
					organizationId,
					workspace: "postdeploy-smoke",
				},
				WORK_LIST_CALLABLE,
				{ limit: 1, view: "board" },
			),
		close: () => client.close(),
	};
}
