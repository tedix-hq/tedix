import { hostname, userInfo } from "node:os";
import type { ExternalAgentSessionExchangeOutput } from "@tedix/api-contract/contracts/external-agent-identity";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	CAPABILITY_SCOPES,
	PLATFORM_OPERATOR_SCOPE,
} from "@tedix/mcp-shared/auth/scopes";
import { type AvailableWorkspace, listAvailableWorkspaces } from "./account";
import { agentTraits } from "./agent-traits";
import type { WorkspaceCredential } from "./credential-store";
import {
	BOOTSTRAP_AWAITING_APPROVAL,
	callGatewayTool,
	createGatewayClient,
	type FetchLike,
	type GatewayClient,
	type GatewayClientFactory,
	parseOwnerApprovalRequirement,
	parseUsedOwnerApproval,
	requiredString,
} from "./external-agent-gateway";
import {
	cacheExchangedCredential,
	endedSessionRecoveryMessage,
	exchangeSession,
	ExternalAgentSessionExchangeError,
	type ExternalAgentSessionTuple,
	resolveExplicitAgentSession,
	storedSession,
} from "./external-agent-session-exchange";
import {
	lacksWorkCatalogScope,
	WORK_CATALOG_SCOPE,
	workCatalogScopeMessage,
} from "./external-agent-work-scopes";
import {
	localExternalAgentMachineKey,
	type StoredAihClient,
	type StoredExternalAgentProfile,
	type StoredExternalAgentSession,
	withExternalAgentStartLock,
} from "./external-agent-store";
import {
	clearBootstrapApproval,
	externalAgentProfileSlot,
	principalServesSession,
	profileNamesOrganization,
	readBootstrapApproval,
	readExternalAgentProfile,
	removeExternalAgentSession,
	storedSessionByKey,
	writeBootstrapApproval,
	writeExternalAgentProfile,
	writeExternalAgentSession,
} from "./external-agent-profile-slots";
import type { TedixHomeClient } from "./home-client";
import { nearestHostHarness } from "./host-ancestry";
import { isMultiOrganizationMcpUrl } from "./oauth-scope-selection";
import {
	cliTargetError,
	resolveCliSelectors,
	resolveCliTarget,
} from "./organization-target";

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

/** A machine principal is shared across harnesses. */
export function defaultLocalPrincipalKey(): string {
	return `local-${localExternalAgentMachineKey()}`;
}

export function localPrincipalDisplayName(): string {
	const user = safeUsername();
	const host = hostname();
	return `Local coding agents (${user || "user"}@${host || "machine"})`;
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
	if (lacksWorkCatalogScope(requested)) {
		throw new Error(
			`--agent-scopes grants Work access without ${WORK_CATALOG_SCOPE}, which \`tedix work\` needs to find Work tools. Add ${WORK_CATALOG_SCOPE} to --agent-scopes, or omit --agent-scopes for the default set. Nothing was enrolled.`,
		);
	}
	return requested.filter((scope) => EXTERNAL_AGENT_AIH_SCOPES.has(scope));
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
	const versionEnv = agentTraits(harness).versionEnv;
	const harnessVersion =
		input.harnessVersion?.trim() ||
		process.env.TEDIX_AGENT_HARNESS_VERSION?.trim() ||
		// Some agents publish their own version to every command they run.
		(versionEnv ? process.env[versionEnv]?.trim() : undefined);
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
		throw cliTargetError(
			`No organization uniquely matches workspace "${options.workspace}".`,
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

export async function startExternalAgentSession(
	options: StartExternalAgentOptions,
): Promise<{
	profile: StoredExternalAgentProfile;
	session: StoredExternalAgentSession;
}> {
	const tuple = resolveSessionTuple(options);
	const started = await withExternalAgentStartLock(
		options.workspace,
		() => startExternalAgentSessionLocked(options, tuple),
		{ waitMs: Math.max(60_000, options.sessionExchangeTimeoutMs ?? 0) },
	);
	if (!started.session)
		throw new Error("External-agent session was not issued.");
	return { profile: started.profile, session: started.session };
}

/** Enroll this machine's principal without opening an Agent-Session. */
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
			? resolveCliTarget({
					url: options.mcpUrl,
					command: "agent",
					workspace: options.workspace,
					organization: options.organization,
					accessToken: options.oauthBearer,
				}).organization
			: resolveCliSelectors(options).organization;
		if (target && !profileNamesOrganization(profile, target)) {
			if (!options.oauthBearer || !options.workspaceCredential) {
				throw cliTargetError(
					`This external-agent profile belongs to organization ${profile.organizationId}. Use --organization ${profile.organizationId} to select it.`,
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
					throw cliTargetError(
						`This external-agent profile belongs to organization ${profile.organizationId}. Use --organization ${profile.organizationId} to select it.`,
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
	// both the AIH capability envelope, which is not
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
	if (!profile) {
		if (!options.oauthBearer || !options.workspaceCredential) {
			throw new Error(
				"A signed-in owner is required for first-time external-agent bootstrap.",
			);
		}
		const agentKey = options.agentKey?.trim() || defaultLocalPrincipalKey();
		const explicitDisplayName = options.displayName?.trim();
		const displayName = explicitDisplayName || localPrincipalDisplayName();
		if (!/^[a-z0-9][a-z0-9_-]{0,119}$/i.test(agentKey)) {
			throw new Error(
				"--agent-key must be 1-120 letters, digits, underscores, or hyphens.",
			);
		}
		const target = isMultiOrganizationMcpUrl(options.mcpUrl)
			? resolveCliTarget({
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
				throw cliTargetError(
					`This workspace belongs to organization ${organization.id}.`,
				);
			// The principal is bound to its own AIH M2M client, never to an API
			// key. That client's token authorizes only the session exchange; the
			// session credential the exchange issues carries the resource-bound
			// MCP capabilities below and nothing wider.
			const requestedScopes = [...new Set(options.scopes ?? [])];
			const requested = resolveExternalAgentBootstrapScopes(requestedScopes);
			const scopes =
				requested.length > 0
					? requested
					: [...CAPABILITY_SCOPES, "connections.execute"];
			// The machine name the dispatcher reports its lanes under, so the
			// Auto approval rule can recognize enrollment from a machine that
			// already runs the owner's lanes.
			const machineName = (
				await import("./machine-tools-identity")
			).machineToolsIdentity(process.env).machineName;
			const createPrincipalInput = {
				organizationId: organization.id,
				key: agentKey,
				displayName,
				credentialBindingType: "aih_m2m",
				mcpServerUrl: organization.mcpUrl,
				scopes,
				metadata: { provisionedBy: "tedix-cli", machineName },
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
			{
				profile = {
					organizationId: organization.id,
					organizationAliases: organization.aliases,
					principalId,
					key: agentKey,
					displayName: enrolledDisplayName,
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
	if (existingProfile && lacksWorkCatalogScope(profile.scopes))
		(options.notice ?? ((message) => console.error(message)))(
			`Notice: ${workCatalogScopeMessage(options.workspace, profile.scopes)}`,
		);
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
	const requestedAt = Date.now();
	try {
		exchange = await exchangeSession(profile, tuple, options);
	} catch (error) {
		if (
			error instanceof ExternalAgentSessionExchangeError &&
			error.code === "session_ended"
		) {
			const hadStoredSession = Boolean(
				storedSessionByKey(profile, tuple.externalSessionKey)
					?.externalSessionKey === tuple.externalSessionKey,
			);
			if (hadStoredSession)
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
	// Admission and the first lane handoff can use the credential issued by start.
	cacheExchangedCredential(slot, profile, session, exchange, requestedAt);
	return { slot, profile, existingProfile, session };
}
