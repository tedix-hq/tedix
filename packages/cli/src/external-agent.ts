import { codeModeLiteral } from "@tedix/api-contract/utils/code-mode-literal";
import { hostname, userInfo } from "node:os";
import {
	type ExternalAgentSessionExchangeOutput,
	ExternalAgentSessionExchangeOutputSchema,
} from "@tedix/api-contract/contracts/external-agent-identity";
import {
	CAPABILITY_SCOPES,
	PLATFORM_OPERATOR_SCOPE,
} from "@tedix/mcp-shared/auth/scopes";
import { type AvailableWorkspace, listAvailableWorkspaces } from "./account";
import { normalizeCodeResult, truncationErrorMessage } from "./code-result";
import {
	readWorkspaceCredentials,
	type WorkspaceCredential,
} from "./credential-store";
import { decodeJwtPayload } from "./jwt-payload";
import {
	clearBootstrapApproval,
	externalAgentProfileSlot,
	localExternalAgentMachineKey,
	profileNamesOrganization,
	profileSlotFamily,
	principalServesSession,
	readBootstrapApproval,
	readExternalAgentProfile,
	writeBootstrapApproval,
	discardExternalAgentCredential,
	laneAgentStoreActive,
	migrateExternalAgentProfile,
	readExternalAgentCredentialEntry,
	writeExternalAgentCredential,
	removeExternalAgentSession,
	type StoredAihClient,
	type StoredExternalAgentProfile,
	type StoredExternalAgentSession,
	writeExternalAgentProfile,
	writeExternalAgentSession,
	withExternalAgentStartLock,
	withExternalAgentCredentialLock,
} from "./external-agent-store";
import { errorText } from "./format";
import { TedixHomeClient } from "./home-client";
import { type AuthResolution, withTimeout } from "./shared";
import { nearestHostHarness } from "./host-ancestry";
import { resolveAgentSession } from "./work-identity";
import {
	createFileWorkAttemptStore,
	type WorkAttemptStore,
} from "./work-attempt-store";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { isMultiOrganizationMcpUrl } from "./oauth-provider";
import { resolveOrganizationTarget } from "./organization-target";

type FetchLike = (
	url: string | URL | Request,
	init?: RequestInit,
) => Promise<Response>;

type GatewayClient = Pick<TedixHomeClient, "runCode" | "close"> &
	Partial<Pick<TedixHomeClient, "runCodeWithDestructiveApproval">>;
type GatewayClientFactory = (options: {
	headers: Record<string, string>;
	credentialProvider?: () => Promise<Record<string, string>>;
	url: string;
}) => GatewayClient;

interface ExternalAgentSessionTuple {
	externalSessionKey: string;
	harness: string;
	harnessVersion: string;
	modelProvider: string;
	modelId: string;
	modelVersion: string;
}

type SessionExchangeRejectionCode =
	| "credential_issuance_in_progress"
	| "credential_binding_mismatch"
	| "immutable_session_conflict"
	| "principal_inactive"
	| "principal_not_found"
	| "enrollment_expired"
	| "exchange_rate_limited"
	| "session_backend_unavailable"
	| "session_ended"
	| "workload_assertion_consumed";

class ExternalAgentSessionExchangeError extends Error {
	constructor(
		readonly code: SessionExchangeRejectionCode | undefined,
		message: string,
	) {
		super(message);
		this.name = "ExternalAgentSessionExchangeError";
	}
}

interface StartExternalAgentOptions {
	workspace: string;
	organization?: string;
	workspaceCredential?: WorkspaceCredential;
	mcpUrl: string;
	oauthBearer?: string;
	agentKey?: string;
	displayName?: string;
	harness?: string;
	harnessVersion?: string;
	modelProvider?: string;
	modelId?: string;
	modelVersion?: string;
	scopes?: string[];
	fetch?: FetchLike;
	/** Overall credential-exchange deadline, including retries and response body. */
	sessionExchangeTimeoutMs?: number;
	/** Resume the parked approval without requesting a replacement. */
	resumeEnrollmentOnly?: boolean;
	listWorkspaces?: () => Promise<AvailableWorkspace[]>;
	createClient?: GatewayClientFactory;
	/** Receives non-fatal notices, such as an ignored --agent-key. Defaults to stderr. */
	notice?: (message: string) => void;
}

/**
 * A machine principal is shared across harnesses. A workspace with a legacy
 * harness-specific principal can also have slots named for other harnesses
 * (see `externalAgentProfileSlot`).
 */
export function defaultLocalPrincipalKey(harness?: string): string {
	const family = harness
		?.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 80)
		.replace(/-+$/, "");
	return [family, "local", localExternalAgentMachineKey()]
		.filter(Boolean)
		.join("-");
}

function localPrincipalDisplayName(harness?: string): string {
	const user = safeUsername();
	const host = hostname();
	return `Local ${harness ? `${harness} agents` : "coding agents"} (${user || "user"}@${host || "machine"})`;
}

/**
 * A profile set up before principals were named for the machine still carries
 * the first agent's name, so every session on it looks like that agent. Point
 * to the one command that fixes it; a name the owner chose stays quiet.
 */
export function renameNotice(
	workspace: string,
	profile: Pick<
		StoredExternalAgentProfile,
		"displayName" | "displayNameConfirmedAt"
	>,
): string | undefined {
	if (profile.displayNameConfirmedAt) return undefined;
	if (profile.displayName === localPrincipalDisplayName()) return undefined;
	return `Notice: every agent session on workspace "${workspace}" appears as "${profile.displayName}". Name it for this machine with: tedix -w ${workspace} agent rename`;
}

function safeUsername(): string {
	try {
		return userInfo().username;
	} catch {
		return process.env.USER ?? process.env.USERNAME ?? "";
	}
}

interface SessionExchangeOptions {
	fetch?: FetchLike;
	sessionExchangeTimeoutMs?: number;
	/** Resume the parked approval without requesting a replacement. */
	resumeEnrollmentOnly?: boolean;
}

const EXTERNAL_AGENT_AIH_SCOPES = new Set<string>([
	...CAPABILITY_SCOPES,
	"connections.execute",
	"connections.admin",
	PLATFORM_OPERATOR_SCOPE,
]);

/**
 * The MCP capability scopes a new principal is granted.
 */
function resolveExternalAgentBootstrapScopes(
	requestedScopes: string[],
): string[] {
	const requested = [...new Set(requestedScopes)];
	const unsupported = requested.filter(
		(scope) => !EXTERNAL_AGENT_AIH_SCOPES.has(scope),
	);
	if (unsupported.length > 0) {
		throw new Error(
			`Unsupported external-agent scope${unsupported.length === 1 ? "" : "s"}: ${unsupported.join(", ")}`,
		);
	}
	return requested.filter((scope) => EXTERNAL_AGENT_AIH_SCOPES.has(scope));
}

/** Mint the short-lived exchange bearer with the principal's own AIH client. */
async function mintAihClientToken(
	client: StoredAihClient,
	fetcher: FetchLike,
	signal: AbortSignal,
): Promise<string> {
	const response = await fetcher(client.tokenUrl, {
		signal,
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "client_credentials",
			client_id: client.clientId,
			client_secret: client.clientSecret,
			resource: client.resource,
		}).toString(),
	});
	const payload: unknown = await response.json().catch(() => undefined);
	const token =
		isRecord(payload) && typeof payload.access_token === "string"
			? payload.access_token
			: "";
	if (!response.ok || !token)
		throw new Error(
			`External-agent identity token request failed (${response.status}). The principal's M2M client may have been revoked; an owner can run \`tedix agent start\` again to enroll this machine afresh.`,
		);
	return token;
}

function requiredString(
	value: unknown,
	label: string,
	context: string,
): string {
	if (typeof value !== "string" || !value.trim()) {
		throw new Error(`${context} returned no ${label}`);
	}
	return value;
}

function createGatewayClient(
	options: Parameters<GatewayClientFactory>[0],
	factory?: GatewayClientFactory,
): GatewayClient {
	return factory?.(options) ?? new TedixHomeClient(options);
}

function gatewayCode(
	namespace: string,
	tool: string,
	input: unknown,
	approvalRequestId?: string,
): string {
	// An owner approval permits one exact retry: the gateway binds it to the
	// call's arguments. A Code Mode callable takes exactly one argument, so
	// the decided request travels as an inline `_meta` key of that object; the
	// gateway strips it before fingerprinting (a second positional argument is
	// dropped, which reopened a fresh request on every start).
	const resumed =
		approvalRequestId && isRecord(input)
			? {
					...input,
					_meta: { "com.tedix/approvalRequestId": approvalRequestId },
				}
			: input;
	return `async () => await ${namespace}.${tool}(${codeModeLiteral(resumed)})`;
}

/** Error prefix for a bootstrap that waits on an owner decision; callers may defer on it. */
export const BOOTSTRAP_AWAITING_APPROVAL =
	"External-agent bootstrap is waiting for owner approval";

/** The owner approval a gateway refusal parked a call on, if that is what it was. */
export function parseOwnerApprovalRequirement(
	error: unknown,
): { approvalRequestId: string; status: string; url?: string } | null {
	const message = error instanceof Error ? error.message : String(error);
	const match =
		/Human approval required\. Request ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}) \(([a-z_]+)\)(?::\s*(\S+?))?(?:\.\s|\.$|$)/i.exec(
			message,
		);
	if (!match) return null;
	return {
		approvalRequestId: match[1]!,
		status: match[2]!.toLowerCase(),
		...(match[3] ? { url: match[3] } : {}),
	};
}

/** The decided request a gateway refusal reports as already run, if that is what it was. */
export function parseUsedOwnerApproval(
	error: unknown,
): { approvalRequestId: string; status: string } | null {
	const message = error instanceof Error ? error.message : String(error);
	const match =
		/Request ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}) was already used \(([a-z_]+)\)/i.exec(
			message,
		);
	if (!match) return null;
	return {
		approvalRequestId: match[1]!,
		status: match[2]!.toLowerCase(),
	};
}

async function callGatewayTool<T>(
	client: GatewayClient,
	namespace: string,
	tool: string,
	input: unknown,
	destructiveReason?: string,
	approvalRequestId?: string,
): Promise<T> {
	const approvedInput =
		destructiveReason && isRecord(input)
			? {
					...input,
					confirmDestructive: true,
					reason: destructiveReason,
				}
			: input;
	const source = gatewayCode(namespace, tool, approvedInput, approvalRequestId);
	const normalized = normalizeCodeResult(
		destructiveReason && client.runCodeWithDestructiveApproval
			? await client.runCodeWithDestructiveApproval(source, destructiveReason)
			: await client.runCode(source),
	);
	if (normalized.truncated) {
		throw new Error(truncationErrorMessage(normalized));
	}
	if (
		isRecord(normalized.value) &&
		(normalized.value.ok === false ||
			(typeof normalized.value.status === "number" &&
				normalized.value.status >= 400))
	) {
		throw new Error(
			String(
				normalized.value.error ??
					normalized.value.message ??
					`${namespace}.${tool} was rejected`,
			),
		);
	}
	return normalized.value as T;
}

function resolveSessionTuple(input: {
	harness?: string;
	harnessVersion?: string;
	modelProvider?: string;
	modelId?: string;
	modelVersion?: string;
}): ExternalAgentSessionTuple {
	let requestedHarness = input.harness?.trim();
	const explicitSession = process.env.TEDIX_AGENT_SESSION?.trim();
	const nativeSessions: Record<string, string | undefined> = {
		codex:
			process.env.CODEX_SESSION_ID?.trim() ||
			process.env.CODEX_THREAD_ID?.trim(),
		"claude-code": process.env.CLAUDE_CODE_SESSION_ID?.trim(),
		devin: process.env.DEVIN_SESSION_ID?.trim(),
		cursor: process.env.CURSOR_TRACE_ID?.trim(),
	};
	if (
		!requestedHarness &&
		!explicitSession &&
		Object.values(nativeSessions).filter(Boolean).length > 1
	) {
		// A launched child inherits its launcher's id; the nearer host owns us.
		const host = nearestHostHarness();
		if (!host || !nativeSessions[host]) {
			throw new Error(
				"Multiple harness session IDs are present. Choose --agent-harness or set TEDIX_AGENT_SESSION to your own immutable <harness>:<session-id> before starting.",
			);
		}
		requestedHarness = host;
	}
	const nativeSession = requestedHarness
		? nativeSessions[requestedHarness]
		: undefined;
	if (requestedHarness && !explicitSession && !nativeSession) {
		throw new Error(
			`No native Agent-Session for harness "${requestedHarness}". Set TEDIX_AGENT_SESSION to your own immutable <harness>:<session-id> before starting; another harness's session cannot be reused.`,
		);
	}
	const selectedSession = explicitSession || nativeSession;
	const detected = resolveExplicitAgentSession(
		requestedHarness && selectedSession && !selectedSession.includes(":")
			? `${requestedHarness}:${selectedSession}`
			: selectedSession,
	);
	const harness = requestedHarness || detected.harness;
	const sessionHarness = detected.session.split(":", 1)[0];
	if (requestedHarness && sessionHarness !== requestedHarness) {
		throw new Error(
			`TEDIX_AGENT_SESSION belongs to harness "${sessionHarness}", not "${requestedHarness}". Set it to your own immutable ${requestedHarness}:<session-id>; the existing session is unchanged.`,
		);
	}
	const harnessVersion =
		input.harnessVersion?.trim() ||
		process.env.TEDIX_AGENT_HARNESS_VERSION?.trim() ||
		// Codex publishes its own version to every command it runs.
		(harness === "codex" ? process.env.CODEX_VERSION?.trim() : undefined);
	const modelProvider =
		input.modelProvider?.trim() ||
		process.env.TEDIX_AGENT_MODEL_PROVIDER?.trim();
	const modelId =
		input.modelId?.trim() || process.env.TEDIX_AGENT_MODEL_ID?.trim();
	const missing = [
		["--agent-harness-version", harnessVersion],
		["--model-provider", modelProvider],
		["--model-id", modelId],
	]
		.filter(([, value]) => !value)
		.map(([flag]) => flag);
	if (missing.length) {
		throw new Error(
			`External-agent credit requires the harness version and model. Missing: ${missing.join(", ")}.`,
		);
	}
	const modelVersion =
		input.modelVersion?.trim() ||
		process.env.TEDIX_AGENT_MODEL_VERSION?.trim() ||
		unpinnedModelVersion(harness, harnessVersion as string, modelId as string);
	return {
		externalSessionKey: detected.session,
		harness,
		harnessVersion: harnessVersion as string,
		modelProvider: modelProvider as string,
		modelId: modelId as string,
		modelVersion,
	};
}

/**
 * Some harnesses (Codex) report a model id but no dated snapshot. Record what
 * is known, marked unpinned, instead of demanding a value the harness cannot
 * give: the model id as served by this exact harness release. It changes when
 * the harness does, so a session never claims a pinned snapshot.
 */
export function unpinnedModelVersion(
	harness: string,
	harnessVersion: string,
	modelId: string,
): string {
	return `unpinned:${modelId}@${harness}/${harnessVersion}`.slice(0, 200);
}

function resolveExplicitAgentSession(
	explicit?: string,
): NonNullable<ReturnType<typeof resolveAgentSession>> & { derived: false } {
	const detected = resolveAgentSession(explicit);
	if (detected?.ambiguousNative?.length) {
		throw new Error(
			`Ambiguous native Agent-Session: ${detected.ambiguousNative.join(", ")}. Set TEDIX_AGENT_SESSION=<harness>:<id> or use --session to select the current session.`,
		);
	}

	if (!detected || detected.derived) {
		throw new Error(
			"External-agent credit requires an explicit Agent-Session. Set TEDIX_AGENT_SESSION (or a native Codex/Claude/Cursor session id) before `tedix agent start`.",
		);
	}
	return { ...detected, derived: false };
}

async function resolveOrganization(options: {
	workspace: string;
	organization?: string;
	workspaceCredential: WorkspaceCredential;
	mcpUrl: string;
	client: Pick<GatewayClient, "runCode">;
	listWorkspaces?: () => Promise<AvailableWorkspace[]>;
}): Promise<{ id: string; aliases: string[]; mcpUrl: string }> {
	const organizations = options.listWorkspaces
		? await options.listWorkspaces()
		: await listAvailableWorkspaces({
				client: options.client as TedixHomeClient,
			});
	const tenant = options.workspaceCredential.org;
	const matches = organizations.filter((org) => {
		if (options.organization)
			return (
				org.org === options.organization ||
				org.slug === options.organization ||
				org.descopeTenantId === options.organization
			);
		if (tenant) return org.descopeTenantId === tenant;
		return org.slug === options.workspace || org.gatewayUrl === options.mcpUrl;
	});
	if (matches.length !== 1) {
		throw new Error(
			`Could not resolve workspace "${options.workspace}" to exactly one organization; run \`tedix orgs\` and re-login to the intended workspace.`,
		);
	}
	const match = matches[0]!;
	return {
		id: match.org,
		aliases: [match.slug, match.descopeTenantId].filter(
			(alias): alias is string => Boolean(alias),
		),
		mcpUrl: match.gatewayUrl ?? options.mcpUrl,
	};
}

/** Whether the workspace's external-agent profile already knows this name. */
export function externalAgentNamesOrganization(
	workspace: string,
	organization: string,
): boolean {
	const { profile } = sessionProfile(workspace, resolveAgentSession()?.session);
	return Boolean(profile && profileNamesOrganization(profile, organization));
}

/** Whether the principal `agent enroll` would use already knows this organization. */
export function externalAgentEnrollmentStatus(
	workspace: string,
	organization: string | undefined,
	harness: string | undefined,
): { configured: boolean; namesOrganization: boolean } {
	const sessionKey = harness?.trim() ? `${harness.trim()}:enroll` : undefined;
	const slot = externalAgentProfileSlot(workspace, sessionKey, {
		organization,
	});
	const profile = readExternalAgentProfile(slot);
	return {
		configured: Boolean(profile),
		namesOrganization: Boolean(
			profile &&
			organization &&
			profileNamesOrganization(profile, organization),
		),
	};
}

/** Select only a name that both identifies the agent and the Connect login selected. */
export function externalAgentContextOrganization(
	profile: Pick<
		StoredExternalAgentProfile,
		"organizationId" | "organizationAliases"
	>,
	credential: WorkspaceCredential | null,
): string | undefined {
	if (!credential?.mcpUrl || !isMultiOrganizationMcpUrl(credential.mcpUrl))
		return undefined;
	const selected = decodeJwtPayload(
		credential.oauthTokens?.access_token ?? "",
	)?.tedixSelectedOrganizations;
	if (!Array.isArray(selected)) return undefined;
	const matches = [
		...new Set(
			selected.filter(
				(id): id is string =>
					typeof id === "string" && profileNamesOrganization(profile, id),
			),
		),
	];
	return matches.length === 1 ? matches[0] : undefined;
}

function storedSession(
	exchange: ExternalAgentSessionExchangeOutput,
): StoredExternalAgentSession {
	return {
		id: exchange.session.id,
		externalSessionKey: exchange.session.externalSessionKey,
		harness: exchange.session.harness,
		harnessVersion: exchange.session.harnessVersion,
		modelProvider: exchange.session.modelProvider,
		modelId: exchange.session.modelId,
		modelVersion: exchange.session.modelVersion,
		startedAt: exchange.session.startedAt,
	};
}

const CREDENTIAL_EXCHANGE_TIMEOUT_MESSAGE =
	"External-agent credential exchange timed out. The local session is unchanged; server-side issuance may still finish. Retry shortly with the same session.";

async function exchangeSession(
	profile: StoredExternalAgentProfile,
	tuple: ExternalAgentSessionTuple,
	options: SessionExchangeOptions,
): Promise<ExternalAgentSessionExchangeOutput> {
	const timeoutMs = options.sessionExchangeTimeoutMs ?? 30_000;
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		throw new Error(
			"Session exchange timeout must be a positive finite duration",
		);
	}
	const controller = new AbortController();
	const deadline = Date.now() + timeoutMs;
	try {
		return await withTimeout(
			exchangeSessionRequest(
				profile,
				tuple,
				options,
				controller.signal,
				deadline,
			),
			timeoutMs,
			CREDENTIAL_EXCHANGE_TIMEOUT_MESSAGE,
		);
	} finally {
		controller.abort();
	}
}

async function exchangeSessionRequest(
	profile: StoredExternalAgentProfile,
	tuple: ExternalAgentSessionTuple,
	options: SessionExchangeOptions,
	signal: AbortSignal,
	deadline: number,
): Promise<ExternalAgentSessionExchangeOutput> {
	const endpoint = new URL("/external-agents/session", profile.mcpUrl);
	const source = profile.credentialSource ?? "stored";
	const fetcher = options.fetch ?? fetch;
	let authHeaders: Record<string, string>;
	if (source === "stored" && profile.aihClient) {
		// The principal's own M2M client proves who is asking; the exchange
		// answers with the session-bound credential the gateway actually honors.
		authHeaders = {
			Authorization: `Bearer ${await mintAihClientToken(profile.aihClient, fetcher, signal)}`,
		};
	} else if (source === "stored" && profile.rawApiKey) {
		// Legacy API-key binding, kept for profiles enrolled before 0.18.
		authHeaders = { "X-API-Key": profile.rawApiKey };
	} else {
		// A lane store holds only its renewed session credential.
		throw new Error(
			"This external-agent profile has no enrollment credential to exchange. Run tedix agent start from the owner terminal.",
		);
	}
	const request: RequestInit = {
		signal,
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			...authHeaders,
		},
		body: JSON.stringify({
			organizationId: profile.organizationId,
			principalId: profile.principalId,
			...tuple,
			metadata: { source: "tedix-cli" },
			scopes: profile.scopes,
			mcpServerUrl: profile.mcpUrl,
			clientName: `tedix-cli ${profile.key} ${tuple.harness}`,
		}),
	};
	let response: Response;
	let payload: unknown;
	let busyRetries = 0;
	let serverRetries = 0;
	let unavailableRetries = 0;
	let rateLimitRetries = 0;
	for (;;) {
		// A network failure is ambiguous and is not retried.
		signal.throwIfAborted();
		response = await fetcher(endpoint, request);
		payload = await response.json().catch(() => undefined);
		signal.throwIfAborted();
		if (
			response.status === 409 &&
			isRecord(payload) &&
			payload.code === "credential_issuance_in_progress"
		) {
			// This exact rejection happens before issuance acquires its lock. Keep
			// retrying the identical idempotent session tuple until the existing
			// overall exchange deadline aborts the controller; a fixed retry count
			// failed healthy concurrent clients whenever issuance took >1.75s.
			await new Promise((resolve) =>
				setTimeout(resolve, Math.min(250 * 2 ** busyRetries, 2_000)),
			);
			busyRetries += 1;
			continue;
		}
		// The backend said it is busy before opening the session: back off with
		// jitter, a bounded number of times, within the exchange deadline.
		if (
			response.status === 503 &&
			isRecord(payload) &&
			payload.code === "session_backend_unavailable" &&
			unavailableRetries < 3
		) {
			const baseMs = 1_000 * 2 ** unavailableRetries;
			unavailableRetries += 1;
			await new Promise((resolve) =>
				setTimeout(resolve, baseMs + Math.random() * baseMs),
			);
			continue;
		}
		// The gateway budgets exchanges per principal and fixed UTC minute, and
		// refuses before issuance. Runners on one machine share that budget, so
		// a synchronized renewal burst waits for the next window with jitter
		// when it fits in the exchange deadline, instead of failing at once.
		if (
			response.status === 429 &&
			isRecord(payload) &&
			payload.code === "exchange_rate_limited" &&
			rateLimitRetries < 2
		) {
			const now = Date.now();
			const waitMs = 60_000 - (now % 60_000) + 250 + Math.random() * 10_000;
			if (now + waitMs + 5_000 < deadline) {
				rateLimitRetries += 1;
				await new Promise((resolve) => setTimeout(resolve, waitMs));
				continue;
			}
		}
		// Preserve the existing single retry for compensated server failures.
		if (response.status >= 500 && serverRetries < 1) {
			serverRetries += 1;
			await new Promise((resolve) => setTimeout(resolve, 250));
			continue;
		}
		break;
	}

	if (!response.ok) {
		const code =
			isRecord(payload) &&
			typeof payload.code === "string" &&
			[
				"credential_issuance_in_progress",
				"credential_binding_mismatch",
				"immutable_session_conflict",
				"principal_inactive",
				"principal_not_found",
				"enrollment_expired",
				"exchange_rate_limited",
				"session_backend_unavailable",
				"session_ended",
				"workload_assertion_consumed",
			].includes(payload.code)
				? (payload.code as SessionExchangeRejectionCode)
				: undefined;
		const messages: Partial<Record<SessionExchangeRejectionCode, string>> = {
			principal_inactive:
				"The external-agent principal is inactive. Ask its owner to inspect its status before retrying.",
			principal_not_found:
				"The external-agent principal no longer exists. Run `tedix agent status`; an owner must enroll this machine again before retrying.",
			enrollment_expired:
				"The cloud agent enrollment has expired. Ask its owner for a new enrollment before retrying.",
			credential_binding_mismatch:
				"External-agent credential does not match the registered principal. Run `tedix agent status` and have an owner inspect the principal credential binding before retrying. The local session is unchanged.",
			immutable_session_conflict: [
				`Agent-Session "${tuple.externalSessionKey}" is already registered with a different harness version or model than ${tuple.harness} ${tuple.harnessVersion} / ${tuple.modelProvider} ${tuple.modelId}.`,
				"A session key is immutable: pass the flags it was registered with (see `tedix agent status`), or start a fresh session:",
				`  export TEDIX_AGENT_SESSION="${tuple.harness}:$(uuidgen | tr 'A-Z' 'a-z')"`,
			].join("\n"),
			exchange_rate_limited:
				"The session exchange is rate limited. Retry shortly with the same immutable session.",
			session_backend_unavailable:
				"The session backend is temporarily unavailable. Retry with the same immutable session; server-side issuance may have changed.",
			workload_assertion_consumed:
				"This workload assertion was already consumed. The session exchange must present a fresh assertion; retry the exchange.",
		};
		// The edge sends fixed public wording, never upstream detail; forward it
		// so an unclassified rejection still says why, not only its status.
		const edgeReason =
			isRecord(payload) && typeof payload.error === "string" && payload.error
				? `: ${payload.error}`
				: "";
		throw new ExternalAgentSessionExchangeError(
			code,
			(code && messages[code]) ??
				`External-agent session exchange failed (${response.status}${code ? `, ${code}` : ""})${edgeReason}. Inspect agent status before retrying; server-side issuance may have changed.`,
		);
	}
	return ExternalAgentSessionExchangeOutputSchema.parse(payload);
}

function endedSessionRecoveryMessage(
	session: Pick<StoredExternalAgentSession, "externalSessionKey" | "harness">,
	staleLocalSessionRemoved: boolean,
): string {
	return [
		`External Agent-Session "${session.externalSessionKey}" has ended and cannot be reopened.`,
		...(staleLocalSessionRemoved
			? ["The stale local session was removed."]
			: []),
		"Start a fresh immutable session before retrying:",
		`  export TEDIX_AGENT_SESSION="${session.harness}:$(uuidgen | tr 'A-Z' 'a-z')"`,
		"  tedix agent start --agent-harness-version <version> --model-provider <provider> --model-id <id> [--model-version <snapshot>]",
		"  export TEDIX_EXTERNAL_AGENT=<principal-key>",
	].join("\n");
}

async function exchangeStoredSession(
	workspace: string,
	profile: StoredExternalAgentProfile,
	stored: StoredExternalAgentSession,
	options: SessionExchangeOptions,
): Promise<ExternalAgentSessionExchangeOutput> {
	try {
		return await exchangeSession(
			profile,
			{
				externalSessionKey: stored.externalSessionKey,
				harness: stored.harness,
				harnessVersion: stored.harnessVersion,
				modelProvider: stored.modelProvider,
				modelId: stored.modelId,
				modelVersion: stored.modelVersion,
			},
			options,
		);
	} catch (error) {
		if (
			error instanceof ExternalAgentSessionExchangeError &&
			error.code === "session_ended"
		) {
			removeExternalAgentSession(workspace, stored.externalSessionKey);
			throw new Error(endedSessionRecoveryMessage(stored, true), {
				cause: error,
			});
		}
		throw error;
	}
}

export async function startExternalAgentSession(
	options: StartExternalAgentOptions,
): Promise<{
	profile: StoredExternalAgentProfile;
	session: StoredExternalAgentSession;
}> {
	const tuple = resolveSessionTuple(options);
	const started = await withExternalAgentStartLock(options.workspace, () =>
		startExternalAgentSessionLocked(options, tuple),
	);
	if (!started.session)
		throw new Error("External-agent session was not issued.");
	return { profile: started.profile, session: started.session };
}

/** Enroll this machine's principal for one harness family without opening an Agent-Session. */
export async function enrollExternalAgentPrincipal(
	options: StartExternalAgentOptions,
): Promise<{
	slot: string;
	profile: StoredExternalAgentProfile;
	existingProfile: boolean;
}> {
	const enrolled = await withExternalAgentStartLock(options.workspace, () =>
		startExternalAgentSessionLocked(options, undefined, true),
	);
	if (!enrolled.profile)
		throw new Error("External-agent principal was not enrolled.");
	return {
		slot: enrolled.slot,
		profile: enrolled.profile,
		existingProfile: enrolled.existingProfile,
	};
}

async function startExternalAgentSessionLocked(
	options: StartExternalAgentOptions,
	tuple: ExternalAgentSessionTuple | undefined,
	enrollOnly = false,
): Promise<{
	slot: string;
	profile: StoredExternalAgentProfile;
	existingProfile: boolean;
	session?: StoredExternalAgentSession;
}> {
	const sessionKey =
		tuple?.externalSessionKey ??
		(options.harness?.trim() ? `${options.harness.trim()}:enroll` : undefined);
	const slot = externalAgentProfileSlot(options.workspace, sessionKey, {
		organization: options.organization,
	});
	let profile = readExternalAgentProfile(slot);
	const existingProfile = Boolean(profile);
	if (profile && sessionKey && !principalServesSession(profile.key, sessionKey))
		throw new Error(
			`Agent-Session "${sessionKey}" cannot act as principal "${profile.key}", which serves another harness.`,
		);
	if (profile && isMultiOrganizationMcpUrl(options.mcpUrl)) {
		const target = options.oauthBearer
			? resolveOrganizationTarget({
					url: options.mcpUrl,
					command: "agent",
					workspace: options.workspace,
					organization: options.organization,
					accessToken: options.oauthBearer,
				}).organization
			: (options.organization ?? process.env.TEDIX_ORGANIZATION?.trim());
		if (target && !profileNamesOrganization(profile, target)) {
			if (!options.oauthBearer || !options.workspaceCredential) {
				throw new Error(
					`This external-agent profile belongs to organization ${profile.organizationId}. Use --organization ${profile.organizationId}, or choose the profile for your intended organization.`,
				);
			}
			const ownerClient = createGatewayClient(
				{
					headers: {
						Authorization: `Bearer ${options.oauthBearer}`,
						"X-Tedix-Organization": target,
					},
					url: options.mcpUrl,
				},
				options.createClient,
			);
			try {
				const organization = await resolveOrganization({
					workspace: options.workspace,
					workspaceCredential: options.workspaceCredential,
					mcpUrl: options.mcpUrl,
					organization: target,
					client: ownerClient,
					listWorkspaces: options.listWorkspaces,
				});
				if (organization.id !== profile.organizationId) {
					throw new Error(
						`This external-agent profile belongs to organization ${profile.organizationId}, not ${organization.id}. Choose the profile for your intended organization.`,
					);
				}
				// Remember the slug so later worker calls with the same
				// TEDIX_ORGANIZATION resolve without an owner login.
				profile = { ...profile, organizationAliases: organization.aliases };
				writeExternalAgentProfile(slot, profile);
			} finally {
				await ownerClient.close();
			}
		}
	}
	// Every harness session on a profile shares its principal and still gets its
	// own Agent-Session, so a different --agent-key is not a reason to fail.
	if (profile && options.agentKey && profile.key !== options.agentKey.trim()) {
		(options.notice ?? ((message) => console.error(message)))(
			`Notice: workspace "${options.workspace}" already uses external-agent principal "${profile.key}"; --agent-key "${options.agentKey.trim()}" was ignored. This run still gets its own Agent-Session.`,
		);
	}
	// Scopes are fixed when the principal is bootstrapped: the block below seeds
	// both the org API key and the AIH capability envelope, and neither is
	// re-issued for an existing profile. Silently ignoring --agent-scopes here
	// would hand an operator a confident "Started ..." line and LESS privilege
	// than they asked for — the exact failure a least-privilege system cannot
	// afford. Fail loudly instead, and say how to actually change the grant.
	if (profile && options.scopes) {
		const requested = [...new Set(options.scopes)].sort();
		const granted = [...new Set(profile.scopes ?? [])].sort();
		if (requested.join(",") !== granted.join(",")) {
			throw new Error(
				`External-agent principal "${profile.key}" already exists with scopes [${granted.join(", ")}]; ` +
					`--agent-scopes [${requested.join(", ")}] cannot be applied to an existing principal. ` +
					"Scopes are granted when the principal is bootstrapped. Enroll a new principal with the scopes you need.",
			);
		}
	}
	const legacyProfile =
		(!enrollOnly || options.resumeEnrollmentOnly) &&
		profile?.rawApiKey &&
		!profile.aihClient &&
		profile.credentialSource !== "proxy" &&
		options.oauthBearer &&
		options.workspaceCredential
			? profile
			: null;
	if (!profile || legacyProfile) {
		if (!options.oauthBearer || !options.workspaceCredential) {
			throw new Error(
				"A signed-in owner is required for first-time external-agent bootstrap.",
			);
		}
		const localHarness =
			slot === options.workspace
				? undefined
				: (tuple?.harness ?? options.harness);
		const agentKey =
			legacyProfile?.key ??
			(options.agentKey?.trim() || defaultLocalPrincipalKey(localHarness));
		const explicitDisplayName =
			legacyProfile?.displayName ?? options.displayName?.trim();
		const displayName =
			explicitDisplayName || localPrincipalDisplayName(localHarness);
		if (!/^[a-z0-9][a-z0-9_-]{0,119}$/i.test(agentKey)) {
			throw new Error(
				"--agent-key must be 1-120 letters, digits, underscores, or hyphens.",
			);
		}
		const target = isMultiOrganizationMcpUrl(options.mcpUrl)
			? resolveOrganizationTarget({
					url: options.mcpUrl,
					command: "agent",
					workspace: options.workspace,
					organization: options.organization,
					accessToken: options.oauthBearer,
				})
			: { headers: {}, organization: undefined };
		const ownerClient = createGatewayClient(
			{
				headers: {
					Authorization: `Bearer ${options.oauthBearer}`,
					...target.headers,
				},
				url: options.mcpUrl,
			},
			options.createClient,
		);
		try {
			const organization = await resolveOrganization({
				workspace: options.workspace,
				organization: target.organization,
				workspaceCredential: options.workspaceCredential,
				mcpUrl: options.mcpUrl,
				client: ownerClient,
				listWorkspaces: options.listWorkspaces,
			});
			const organizationName = target.organization ?? organization.id;
			if (
				options.organization &&
				!target.organization &&
				![organization.id, ...organization.aliases].includes(
					options.organization,
				)
			)
				throw new Error(
					`Cannot enroll for organization "${options.organization}" using a workspace for "${organization.id}". Choose the workspace for the runner's organization.`,
				);
			if (legacyProfile && organization.id !== legacyProfile.organizationId)
				throw new Error(
					"Stored-key migration requires the runner's organization.",
				);
			// The principal is bound to its own AIH M2M client, never to an API
			// key. That client's token authorizes only the session exchange; the
			// session credential the exchange issues carries the resource-bound
			// MCP capabilities below and nothing wider.
			const requestedScopes = [...new Set(options.scopes ?? [])];
			const requested = resolveExternalAgentBootstrapScopes(requestedScopes);
			const scopes =
				legacyProfile?.scopes ??
				(requested.length > 0
					? requested
					: [...CAPABILITY_SCOPES, "connections.execute"]);
			// The machine name the dispatcher reports its lanes under, so the
			// Auto approval rule can recognize enrollment from a machine that
			// already runs the owner's lanes.
			const machineName = (
				await import("./lane-machine-tools")
			).machineToolsIdentity(process.env).machineName;
			const createPrincipalInput = {
				organizationId: organization.id,
				key: agentKey,
				displayName,
				credentialBindingType: "aih_m2m",
				mcpServerUrl: legacyProfile?.mcpUrl ?? organization.mcpUrl,
				scopes,
				metadata: { provisionedBy: "tedix-cli", machineName },
				...(legacyProfile && {
					migrateStoredKey: {
						principalId: legacyProfile.principalId,
						apiKeyId: legacyProfile.apiKeyId,
					},
				}),
			};
			// Enrolling an identity may be human-reserved, so a first bootstrap may
			// park here. Hostname changes can alter the generated display and
			// machine names. Replay those labels from the original request when
			// the target, principal and all other enrollment inputs still match.
			const parked = readBootstrapApproval(slot);
			const comparableInput = parked && {
				...parked.input,
				...(!explicitDisplayName && { displayName }),
				metadata: isRecord(parked.input.metadata)
					? { ...parked.input.metadata, machineName }
					: parked.input.metadata,
			};
			let resumeId =
				parked &&
				JSON.stringify(comparableInput) === JSON.stringify(createPrincipalInput)
					? parked.approvalRequestId
					: undefined;
			if (options.resumeEnrollmentOnly && !resumeId)
				throw new Error("No matching runner identity approval to resume.");
			let principal: Record<string, unknown>;
			let enrolledDisplayName = displayName;
			let replacedStatus: string | undefined;
			for (;;) {
				const input = resumeId && parked ? parked.input : createPrincipalInput;
				try {
					principal = await callGatewayTool<Record<string, unknown>>(
						ownerClient,
						"external",
						"create_external_agent_principal",
						input,
						undefined,
						resumeId,
					);
					if (typeof input.displayName === "string")
						enrolledDisplayName = input.displayName;
					break;
				} catch (error) {
					const approval = parseOwnerApprovalRequirement(error);
					const used = parseUsedOwnerApproval(error);
					const stale =
						approval &&
						["expired", "rejected", "missing"].includes(approval.status)
							? approval
							: used;
					if (resumeId && stale?.approvalRequestId === resumeId) {
						replacedStatus = stale.status;
						resumeId = undefined;
						clearBootstrapApproval(slot);
						if (options.resumeEnrollmentOnly) throw error;
						continue;
					}
					if (approval) {
						if (approval.status === "pending") {
							writeBootstrapApproval(slot, {
								approvalRequestId: approval.approvalRequestId,
								input,
								requestedAt: new Date().toISOString(),
							});
							throw new Error(
								`${BOOTSTRAP_AWAITING_APPROVAL} ${approval.approvalRequestId} for principal "${agentKey}" in organization "${organizationName}": enrolling its identity is human-reserved.${replacedStatus ? ` The previous request is ${replacedStatus}.` : ""}${approval.url ? ` Decide at ${approval.url}.` : ""} The next \`tedix agent enroll\` or \`tedix agent start\` for this harness resumes that request; no identity was issued.`,
							);
						}
						clearBootstrapApproval(slot);
						throw new Error(
							`Owner approval ${approval.approvalRequestId} for the "${agentKey}" identity in organization "${organizationName}" is ${approval.status}; no identity was issued. Run \`tedix agent enroll\` or \`tedix agent start\` again to request a fresh decision.`,
						);
					}
					throw error;
				}
			}
			const credential = isRecord(principal.credential)
				? principal.credential
				: null;
			const aihClient: StoredAihClient = {
				clientId: requiredString(
					credential?.clientId,
					"M2M client id",
					"create_external_agent_principal",
				),
				clientSecret: requiredString(
					credential?.clientSecret,
					"M2M client secret",
					"create_external_agent_principal",
				),
				tokenUrl: requiredString(
					credential?.tokenUrl,
					"M2M token URL",
					"create_external_agent_principal",
				),
				resource: requiredString(
					credential?.resource,
					"M2M resource",
					"create_external_agent_principal",
				),
			};
			const principalId = requiredString(
				principal.id,
				"principal id",
				"create_external_agent_principal",
			);
			if (legacyProfile) {
				if (principalId !== legacyProfile.principalId)
					throw new Error(
						"Stored-key migration returned a different principal.",
					);
				profile = migrateExternalAgentProfile(
					slot,
					legacyProfile,
					aihClient,
					organization.aliases,
				);
			} else {
				profile = {
					organizationId: organization.id,
					organizationAliases: organization.aliases,
					principalId,
					key: agentKey,
					displayName: enrolledDisplayName,
					apiKeyId: "",
					aihClient,
					// The API leaves out connection scopes the resource does not
					// register; keep what the identity actually holds.
					scopes:
						isRecord(principal.metadata) &&
						Array.isArray(principal.metadata.allowedScopes)
							? principal.metadata.allowedScopes.filter(
									(scope): scope is string => typeof scope === "string",
								)
							: scopes,
					mcpUrl: organization.mcpUrl,
					createdAt: new Date().toISOString(),
					displayNameConfirmedAt: new Date().toISOString(),
					sessions: {},
				};
				writeExternalAgentProfile(slot, profile);
			}
			clearBootstrapApproval(slot);
		} finally {
			await ownerClient.close();
		}
	}
	if (enrollOnly) return { slot, profile, existingProfile };
	if (!tuple)
		throw new Error(
			"External-agent enrollment did not produce a session tuple.",
		);
	if (existingProfile) {
		const notice = renameNotice(options.workspace, profile);
		if (notice)
			(options.notice ?? ((message) => console.error(message)))(notice);
	}
	let exchange: ExternalAgentSessionExchangeOutput;
	try {
		exchange = await exchangeSession(profile, tuple, options);
	} catch (error) {
		if (
			error instanceof ExternalAgentSessionExchangeError &&
			error.code === "session_ended"
		) {
			const hadStoredSession = Boolean(
				profile.sessions[tuple.externalSessionKey],
			);
			removeExternalAgentSession(slot, tuple.externalSessionKey);
			throw new Error(
				endedSessionRecoveryMessage(
					{
						externalSessionKey: tuple.externalSessionKey,
						harness: tuple.harness,
					},
					hadStoredSession,
				),
				{ cause: error },
			);
		}
		throw error;
	}
	const session = storedSession(exchange);
	profile = writeExternalAgentSession(slot, profile, session);
	// Keep the just-issued credential ACTIVE — do not revoke it here. It stays
	// live so the session's first real operation reuses this exact Descope MCP
	// client (server-side reuse) instead of minting a fresh one. Session
	// teardown revokes it via end_external_agent_session; an abandoned session
	// falls to the external-agent-mcp-client-reaper once its token expires.
	return { slot, profile, existingProfile, session };
}

export function externalAgentStatus(
	workspace: string,
	organization?: string,
	harness?: string,
): Record<string, unknown> {
	const { profile, session } = sessionProfile(
		workspace,
		harness ? `${harness}:start` : resolveAgentSession()?.session,
		organization,
	);
	if (!profile) return { configured: false, workspace };
	return {
		configured: true,
		workspace,
		principalId: profile.principalId,
		key: profile.key,
		displayName: profile.displayName,
		organizationId: profile.organizationId,
		mcpUrl: profile.mcpUrl,
		scopes: profile.scopes,
		currentSession: session ?? null,
		sessionCount: Object.keys(profile.sessions).length,
		credentialStored: true,
		credentialKind: profile.aihClient
			? "aih_m2m"
			: profile.rawApiKey
				? "api_key"
				: "session_only",
	};
}

function findStoredSession(
	profile: StoredExternalAgentProfile,
	resolvedSessionKey: string,
): StoredExternalAgentSession | undefined {
	const exact = profile.sessions[resolvedSessionKey];
	if (exact) return exact;
	const explicit = process.env.TEDIX_AGENT_SESSION?.trim();
	if (!explicit || explicit.includes(":")) return undefined;
	const matches = Object.values(profile.sessions).filter(
		(session) => session.externalSessionKey.split(":").at(-1) === explicit,
	);
	if (matches.length > 1) {
		throw new Error(
			`Agent-Session "${explicit}" is ambiguous across stored harnesses. Set TEDIX_AGENT_SESSION to the full <harness>:<id> key.`,
		);
	}
	return matches[0];
}

/**
 * The profile slot holding this session, else the slot its harness would use.
 * A bare TEDIX_AGENT_SESSION id resolves under the detected harness, so it may
 * name a session stored in the shared slot rather than its harness slot.
 */
function sessionProfile(
	workspace: string,
	sessionKey: string | undefined,
	organization?: string,
): {
	slot: string;
	profile: StoredExternalAgentProfile | null;
	session?: StoredExternalAgentSession;
} {
	const slot = externalAgentProfileSlot(workspace, sessionKey, {
		organization,
	});
	if (sessionKey)
		for (const candidate of new Set([slot, workspace])) {
			const profile = readExternalAgentProfile(candidate);
			const session = profile && findStoredSession(profile, sessionKey);
			if (
				session &&
				principalServesSession(profile.key, session.externalSessionKey)
			)
				return { slot: candidate, profile, session };
		}
	return { slot, profile: readExternalAgentProfile(slot) };
}

function currentSessionContext(
	workspace: string,
	sessionKey?: string,
	organization?: string,
): {
	slot: string;
	profile: StoredExternalAgentProfile;
	session: StoredExternalAgentSession;
} {
	const current = resolveExplicitAgentSession(sessionKey);
	const { slot, profile, session } = sessionProfile(
		workspace,
		current.session,
		organization,
	);
	if (!profile) throw new Error("No external-agent profile is configured.");
	if (!session || (sessionKey && session.externalSessionKey !== sessionKey)) {
		throw new Error(`Agent-Session "${current.session}" has not been started.`);
	}
	return { slot, profile, session };
}

export async function resolveExternalAgentAuth(options: {
	workspace: string;
	organization?: string;
	selector: string;
	/** Full admitted Agent-Session key for callers that host multiple sessions. */
	sessionKey?: string;
	fetch?: FetchLike;
	/** Overall credential-exchange deadline, including retries and response body. */
	sessionExchangeTimeoutMs?: number;
	/** Resume the parked approval without requesting a replacement. */
	resumeEnrollmentOnly?: boolean;
	createClient?: GatewayClientFactory;
}): Promise<AuthResolution> {
	let pending: Promise<Record<string, string>> | undefined;
	const credentialProvider = () =>
		(pending ??= resolveExternalAgentCredential(options).finally(() => {
			pending = undefined;
		}));
	const credential = await resolveExternalAgentCredential(options);
	const { slot, profile, session } = currentSessionContext(
		options.workspace,
		options.sessionKey,
		options.organization,
	);
	return {
		headers: credential,
		credentialProvider,
		discardCredential: () =>
			discardExternalAgentCredential(
				slot,
				undefined,
				session.externalSessionKey,
			),
		mcpUrl: profile.mcpUrl,
		organization: externalAgentContextOrganization(
			profile,
			readWorkspaceCredentials(options.workspace),
		),
		source: `external-agent:${profile.key}:${session.id}`,
	};
}

async function resolveExternalAgentCredential(
	options: Parameters<typeof resolveExternalAgentAuth>[0],
): Promise<Record<string, string>> {
	const {
		slot,
		profile,
		session: stored,
	} = currentSessionContext(
		options.workspace,
		options.sessionKey,
		options.organization,
	);
	if (
		options.organization &&
		!profileNamesOrganization(profile, options.organization)
	) {
		throw new Error(
			`This external-agent profile belongs to organization ${profile.organizationId}. Use --organization ${profile.organizationId}, or choose the profile for your intended organization.`,
		);
	}
	const selector = options.selector.trim();
	if (!/^(1|true)$/i.test(selector) && selector !== profile.key) {
		throw new Error(
			`TEDIX_EXTERNAL_AGENT selects "${selector}", but this workspace is bound to "${profile.key}".`,
		);
	}
	const credential = await issueSessionCredential(
		slot,
		profile,
		stored,
		options,
	);
	return { Authorization: `Bearer ${credential.accessToken}` };
}

/** Reuse the cached session credential when it outlives `minimumMs`, else exchange. */
async function issueSessionCredential(
	slot: string,
	profile: StoredExternalAgentProfile,
	stored: StoredExternalAgentSession,
	options: SessionExchangeOptions,
	minimumMs = 0,
): Promise<{ accessToken: string; expiresAt?: number }> {
	const cached = readExternalAgentCredentialEntry(slot, profile, stored);
	if (cached && cached.expiresAt - Date.now() > minimumMs) return cached;
	if (laneAgentStoreActive())
		throw new Error(
			"[tedix] This lane's Tedix credential expired. The dispatcher renews it every minute; retry shortly, and report a stalled dispatcher if it stays expired.",
		);
	const timeoutMs = options.sessionExchangeTimeoutMs ?? 30_000;
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
		throw new Error(
			"Session exchange timeout must be a positive finite duration",
		);
	const deadline = Date.now() + timeoutMs;
	return withExternalAgentCredentialLock(
		slot,
		profile,
		stored,
		deadline,
		async () => {
			// A process ahead of us may have populated the shared cache while we waited.
			const refreshed = readExternalAgentCredentialEntry(slot, profile, stored);
			if (refreshed && refreshed.expiresAt - Date.now() > minimumMs)
				return refreshed;
			const exchangeStartedAt = Date.now();
			const remainingMs = deadline - exchangeStartedAt;
			if (remainingMs <= 0) {
				throw new Error(CREDENTIAL_EXCHANGE_TIMEOUT_MESSAGE);
			}
			const exchange = await exchangeStoredSession(slot, profile, stored, {
				...options,
				sessionExchangeTimeoutMs: remainingMs,
			});
			const session = storedSession(exchange);
			// Cache conservatively from request start, never from delayed response receipt.
			// The gateway still checks live principal/session authority on every call.
			if (
				session.id !== stored.id ||
				exchange.credential.mcpServerUrl !== profile.mcpUrl
			)
				return { accessToken: exchange.credential.accessToken };
			const expiresAt =
				exchangeStartedAt +
				Math.min(exchange.credential.expiresIn * 1000, 300_000) -
				60_000;
			writeExternalAgentCredential(
				slot,
				profile,
				stored,
				exchange.credential.accessToken,
				expiresAt,
			);
			// No `cleanup` revoke: the credential stays active after use so the next
			// operation reuses THIS Descope MCP client (server-side reuse) instead of
			// minting a fresh one on every call — the source of the TPA over-minting.
			// Revocation happens only at session teardown (end_external_agent_session)
			// or via the external-agent-mcp-client-reaper for abandoned sessions.
			return { accessToken: exchange.credential.accessToken, expiresAt };
		},
	);
}

/**
 * Write a lane-only store holding one session and its short-lived credential.
 * Enrollment secrets (API key, M2M client) stay in the host store, which the
 * sandbox denies; the lane cannot exchange and relies on this renewal.
 */
export async function writeLaneExternalAgentCredential(options: {
	workspace: string;
	organization?: string;
	sessionKey: string;
	storeDir: string;
	fetch?: FetchLike;
}): Promise<{ principalKey: string; expiresAt: number }> {
	const { slot, profile, session } = sessionProfile(
		options.workspace,
		options.sessionKey,
		options.organization,
	);
	if (!profile || session?.externalSessionKey !== options.sessionKey)
		throw new Error(
			`Agent-Session "${options.sessionKey}" has not been started.`,
		);
	// A renewal may wait out one exchange rate-limit window; the remaining
	// lifetime it requires covers that wait.
	const credential = await issueSessionCredential(
		slot,
		profile,
		session,
		{ sessionExchangeTimeoutMs: 90_000, ...options },
		120_000,
	);
	if (!credential.expiresAt)
		throw new Error("The lane credential is not bound to its Agent-Session.");
	const { rawApiKey: _apiKey, aihClient: _client, ...shared } = profile;
	const lane: StoredExternalAgentProfile = {
		...shared,
		credentialSource: "proxy",
		sessions: { [session.externalSessionKey]: session },
	};
	const store = { configDir: options.storeDir };
	// An organization-specific host slot may be found via other host profiles.
	// The isolated store has only the selected organization.
	const laneSlot = slot.includes("@") ? options.workspace : slot;
	writeExternalAgentProfile(laneSlot, lane, store);
	writeExternalAgentCredential(
		laneSlot,
		lane,
		session,
		credential.accessToken,
		credential.expiresAt,
		store,
	);
	return { principalKey: profile.key, expiresAt: credential.expiresAt };
}

async function withExternalAgentClient<T>(
	workspace: string,
	options: { fetch?: FetchLike; createClient?: GatewayClientFactory },
	action: (context: {
		client: GatewayClient;
		profile: StoredExternalAgentProfile;
		session: StoredExternalAgentSession;
	}) => Promise<T>,
): Promise<T> {
	// External-agent credentials are NOT revoked per operation — they persist so
	// the next call reuses the same Descope MCP client (server-side reuse).
	// Session teardown (end_external_agent_session) does the revocation.
	const { profile } = currentSessionContext(workspace);
	const auth = await resolveExternalAgentAuth({
		workspace,
		selector: profile.key,
		...options,
	});
	const client = createGatewayClient(
		{
			headers: auth.headers,
			credentialProvider: auth.credentialProvider,
			url: profile.mcpUrl,
		},
		options.createClient,
	);
	const session = currentSessionContext(workspace).session;
	try {
		return await action({ client, profile, session });
	} finally {
		await client.close();
	}
}

export async function checkpointExternalAgentKnowledge(options: {
	workspace: string;
	idempotencyKey: string;
	workItemId: string;
	summary: string;
	evidenceRefs?: string[];
	artifactRef?: string;
	fetch?: FetchLike;
	/** Overall credential-exchange deadline, including retries and response body. */
	sessionExchangeTimeoutMs?: number;
	/** Resume the parked approval without requesting a replacement. */
	resumeEnrollmentOnly?: boolean;
	createClient?: GatewayClientFactory;
}): Promise<Record<string, unknown>> {
	return withExternalAgentClient(
		options.workspace,
		options,
		({ client, profile, session }) =>
			callGatewayTool(
				client,
				"external",
				"record_external_agent_knowledge_checkpoint",
				{
					organizationId: profile.organizationId,
					principalId: profile.principalId,
					sessionId: session.id,
					idempotencyKey: options.idempotencyKey,
					workItemId: options.workItemId,
					summary: options.summary,
					evidenceRefs: options.evidenceRefs ?? [],
					...(options.artifactRef ? { artifactRef: options.artifactRef } : {}),
				},
			),
	);
}

export async function finishExternalAgentSession(options: {
	workspace: string;
	idempotencyKey?: string;
	workItemId?: string;
	noHandoffReason?: string;
	zeroWorkReason?: string;
	fetch?: FetchLike;
	/** Overall credential-exchange deadline, including retries and response body. */
	sessionExchangeTimeoutMs?: number;
	/** Resume the parked approval without requesting a replacement. */
	resumeEnrollmentOnly?: boolean;
	createClient?: GatewayClientFactory;
	attemptStore?: WorkAttemptStore;
}): Promise<StoredExternalAgentSession> {
	if (options.noHandoffReason && options.zeroWorkReason) {
		throw new Error(
			"External Agent-Session finish accepts one knowledge disposition.",
		);
	}
	if (options.zeroWorkReason && options.workItemId) {
		throw new Error("Zero-work finish must not reference a Work Item.");
	}
	if (
		options.noHandoffReason &&
		(!options.idempotencyKey || !options.workItemId)
	) {
		throw new Error(
			"Explicit no-handoff finish requires a work item id and --idempotency-key.",
		);
	}
	if (options.zeroWorkReason && !options.idempotencyKey) {
		throw new Error("Zero-work finish requires --idempotency-key.");
	}
	let ended = false;
	const attemptStore = options.attemptStore ?? createFileWorkAttemptStore();
	const session = await withExternalAgentClient(
		options.workspace,
		options,
		async ({ client, profile, session }) => {
			if (options.noHandoffReason) {
				await callGatewayTool(
					client,
					"external",
					"record_external_agent_knowledge_disposition",
					{
						organizationId: profile.organizationId,
						principalId: profile.principalId,
						sessionId: session.id,
						type: "no_handoff",
						idempotencyKey: options.idempotencyKey,
						workItemId: options.workItemId,
						reason: options.noHandoffReason,
					},
				);
			}
			let settleError: unknown;
			if (options.workItemId) {
				const attemptKey = {
					workspace: options.workspace,
					actor: "credential",
					agentSession: session.externalSessionKey,
					workItemId: options.workItemId,
				};
				const attemptId = attemptStore.get(attemptKey);
				if (attemptId) {
					try {
						await callGatewayTool(client, "work", "settle_work_item_attempt", {
							id: options.workItemId,
							attemptId,
							outcome: "cancelled",
							summary:
								"External Agent-Session ended with an unfinished attempt.",
						});
						attemptStore.remove(attemptKey, attemptId);
					} catch (error) {
						settleError = error;
					}
				}
			}
			try {
				await callGatewayTool(
					client,
					"external",
					"end_external_agent_session",
					{
						organizationId: profile.organizationId,
						principalId: profile.principalId,
						sessionId: session.id,
						...(options.zeroWorkReason
							? {
									zeroWorkDisposition: {
										idempotencyKey: options.idempotencyKey,
										reason: options.zeroWorkReason,
									},
								}
							: {}),
					},
					"End the current external Agent-Session",
				);
			} catch (endError) {
				if (settleError) {
					throw new Error(
						`Could not settle the Work Item attempt (${errorText(settleError)}) or end the external Agent-Session (${errorText(endError)}).`,
					);
				}
				throw endError;
			}
			ended = true;
			return session;
		},
	);
	if (ended)
		removeExternalAgentSession(
			externalAgentProfileSlot(options.workspace, session.externalSessionKey),
			session.externalSessionKey,
		);
	return session;
}

/**
 * Renames this profile's principal for the people reading the board. The key
 * is immutable: commit provenance and every stored session refer to it.
 */
export async function renameExternalAgentPrincipal(options: {
	workspace: string;
	oauthBearer: string;
	/** Gateway the owner's login belongs to; a Connect token is not valid elsewhere. */
	mcpUrl?: string;
	organization?: string;
	displayName?: string;
	createClient?: GatewayClientFactory;
}): Promise<{ key: string; displayName: string; previous: string }> {
	// The current harness's principal, else the workspace's shared one.
	const own = sessionProfile(options.workspace, resolveAgentSession()?.session);
	const slot = own.profile ? own.slot : options.workspace;
	const profile = own.profile ?? readExternalAgentProfile(slot);
	if (!profile) throw new Error("No external-agent profile is configured.");
	const displayName =
		options.displayName?.trim() ||
		localPrincipalDisplayName(profileSlotFamily(slot));
	const url = options.mcpUrl ?? profile.mcpUrl;
	const target = isMultiOrganizationMcpUrl(url)
		? resolveOrganizationTarget({
				url,
				command: "agent",
				workspace: options.workspace,
				organization: options.organization,
				accessToken: options.oauthBearer,
			})
		: { headers: {} };
	const client = createGatewayClient(
		{
			headers: {
				Authorization: `Bearer ${options.oauthBearer}`,
				...target.headers,
			},
			url,
		},
		options.createClient,
	);
	try {
		const renamed = await callGatewayTool<Record<string, unknown>>(
			client,
			"external",
			"rename_external_agent_principal",
			{
				organizationId: profile.organizationId,
				principalId: profile.principalId,
				displayName,
			},
		);
		const stored = requiredString(
			renamed.displayName,
			"display name",
			"rename_external_agent_principal",
		);
		writeExternalAgentProfile(slot, {
			...profile,
			displayName: stored,
			displayNameConfirmedAt: new Date().toISOString(),
		});
		return {
			key: profile.key,
			displayName: stored,
			previous: profile.displayName,
		};
	} finally {
		await client.close();
	}
}

export async function listStaleExternalAgentKnowledgeSessions(options: {
	workspace: string;
	oauthBearer: string;
	staleBefore: string;
	limit?: number;
	createClient?: GatewayClientFactory;
}): Promise<Record<string, unknown>[]> {
	const profile = readExternalAgentProfile(options.workspace);
	if (!profile) throw new Error("No external-agent profile is configured.");
	const client = createGatewayClient(
		{
			headers: { Authorization: `Bearer ${options.oauthBearer}` },
			url: profile.mcpUrl,
		},
		options.createClient,
	);
	try {
		return await callGatewayTool(
			client,
			"external",
			"list_stale_external_agent_knowledge_sessions",
			{
				organizationId: profile.organizationId,
				staleBefore: options.staleBefore,
				limit: options.limit ?? 100,
			},
		);
	} finally {
		await client.close();
	}
}
