import {
	currentSessionContext,
	resolveExternalAgentAuth,
	sessionProfile,
} from "./external-agent-credentials";
import {
	callGatewayTool,
	createGatewayClient,
	type FetchLike,
	type GatewayClient,
	type GatewayClientFactory,
	requiredString,
} from "./external-agent-gateway";
import { localPrincipalDisplayName } from "./external-agent-local-principal";
import {
	type StoredExternalAgentProfile,
	type StoredExternalAgentSession,
} from "./external-agent-store";
import {
	externalAgentProfileSlot,
	profileNamesOrganization,
	readExternalAgentProfile,
	removeExternalAgentSession,
	writeExternalAgentProfile,
} from "./external-agent-profile-slots";
import { errorText } from "./format-trace-inspect";
import { isMultiOrganizationMcpUrl } from "./oauth-scope-selection";
import { resolveCliTarget } from "./organization-target";
import {
	createFileWorkAttemptStore,
	type WorkAttemptStore,
} from "./work-attempt-store";
import { resolveAgentSession } from "./work-identity";

/** Whether the workspace's external-agent profile already knows this name. */
export function externalAgentNamesOrganization(
	workspace: string,
	organization: string,
	harness?: string,
): boolean {
	const { profile } = sessionProfile(
		workspace,
		statusSessionKey(harness),
		organization,
	);
	return Boolean(
		profile && profileNamesOrganization(profile, organization, workspace),
	);
}

function statusSessionKey(harness?: string) {
	const current = resolveAgentSession()?.session;
	return harness && !current?.startsWith(`${harness}:`)
		? `${harness}:start`
		: current;
}

export function externalAgentStatus(
	workspace: string,
	organization?: string,
	harness?: string,
): Record<string, unknown> {
	const { profile, session } = sessionProfile(
		workspace,
		statusSessionKey(harness),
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
		credentialKind: profile.aihClient ? "aih_m2m" : "session_only",
	};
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
						await callGatewayTool(client, "work", "settle_work_attempt", {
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
		options.displayName?.trim() || localPrincipalDisplayName();
	const url = options.mcpUrl ?? profile.mcpUrl;
	const target = isMultiOrganizationMcpUrl(url)
		? resolveCliTarget({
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
