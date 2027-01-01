import { call } from "@orpc/server";
import { z } from "zod";
import { JsonValueSchema } from "@tedix/api-contract/schemas/common";
import { PersonalResourceToolBindingSchema } from "@tedix/api-contract/schemas/personal-resource-tool-binding";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { resolveToolAnnotations } from "@tedix/api-contract/schemas/tool-policy-metadata";
import type { WorkspaceAppSession } from "@tedix/auth/workspace-app-session";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { getAppByIdWithToolsForOrganization } from "@tedix/db/queries/app-records";
import {
	createOsGadgetExecution,
	settleOsAppCallExecution,
} from "@tedix/db/queries/os-workspaces/executions";
import type { OsWorkspaceResourceRow } from "@tedix/db/schema/os-workspaces";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import {
	CREDENTIAL_MISSING_META_KEY,
	NOT_DISPATCHED_META_KEY,
	readConnectionRecovery,
} from "@tedix/mcp-shared/tool-result";
import { uncallableAddress } from "@tedix/mcp-shared/tool-address";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { requestFirstPartyMcp } from "../lib/first-party-mcp";
import { canonicalDigest } from "../lib/blueprint-digest";
import { signWorkspaceStandingDispatch } from "./workspace-standing-access";
import { createError, ErrorCodes, type BaseContext } from "../rpc/orpc";
import { evaluateOwnAccess, ownAccessRefusal } from "./connection-access-check";
import {
	resolveActingAccount,
	resolveWorkspaceDefaultAccount,
} from "./os-app-connection-account";
import {
	checkResourceBindingPath,
	refuseConnectionCall,
	WorkspaceConnectionNotConnected,
	WorkspaceConnectionWriteUnconfirmed,
} from "./os-app-connection-guards";
import {
	observationReceipt,
	type ConnectionCaller,
} from "./os-app-connection-receipt";

const inputSchema = z.strictObject({
	appId: z.string().min(1),
	toolId: z.string().min(1),
	arguments: z.record(z.string(), JsonValueSchema),
	approvalRequestId: z.uuid().optional(),
	allowStanding: z.literal(true).optional(),
});

/** App sessions retain their existing actor and preview boundary. */
export async function callWorkspaceAppConnection(
	context: BaseContext,
	session: WorkspaceAppSession,
	resource: OsWorkspaceResourceRow,
	input: unknown,
) {
	try {
		return await callWorkspaceResourceConnection(
			context,
			{ kind: "app", session },
			resource,
			input,
		);
	} catch (error) {
		if (error instanceof WorkspaceConnectionNotConnected)
			throw createError(ErrorCodes.FORBIDDEN, error.message);
		throw error;
	}
}

/** All resource, tool, argument, account, access and dispatch checks live here. */
export async function callWorkspaceResourceConnection(
	context: BaseContext,
	caller: ConnectionCaller,
	resource: OsWorkspaceResourceRow,
	input: unknown,
) {
	const args = inputSchema.parse(input);
	const writing = caller.kind === "agent" && caller.operation === "write";
	const standingAccount =
		writing &&
		args.allowStanding &&
		!args.approvalRequestId &&
		resource.connectionScope === "tenant" &&
		resource.resourceType === "account";
	if (writing && caller.actor.kind !== "user" && !standingAccount)
		refuseConnectionCall();
	if (caller.kind === "app") {
		const session = caller.session;
		if (
			context.authType !== "user" ||
			!context.user?.sub ||
			session.principal.kind !== "user" ||
			session.principal.id !== context.user.sub ||
			session.actorUserId !== context.user.sub ||
			!["build", "owner"].includes(session.role) ||
			session.previewId
		)
			refuseConnectionCall();
	}
	const workspaceId =
		caller.kind === "app" ? caller.session.workspaceId : caller.workspaceId;
	const actingUserId =
		caller.kind === "app"
			? (context.user?.sub ?? null)
			: caller.actor.kind === "user"
				? caller.actor.id
				: null;
	const tediId =
		caller.kind === "agent" && caller.actor.kind === "tedi"
			? caller.actor.tediId
			: undefined;
	const defaultAccount =
		resource.connectionScope === "tenant" &&
		resource.resourceType === "account" &&
		resource.connectionInstanceId === null;
	if (
		resource.organizationId !== context.organizationId ||
		resource.workspaceId !== workspaceId ||
		resource.status !== "active" ||
		(!resource.connectionInstanceId &&
			(!defaultAccount ||
				(writing && !standingAccount) ||
				caller.kind !== "agent")) ||
		resource.providerId === "tedix" ||
		!["user", "tenant"].includes(resource.connectionScope)
	)
		refuseConnectionCall();
	if (!actingUserId && resource.connectionScope === "user")
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only a signed-in person can read a personal account.",
		);
	const surface = await getAppByIdWithToolsForOrganization(
		context.db,
		args.appId,
		resource.organizationId,
	);
	const tool = surface?.tools.find(
		(row) => row.enabled && row.toolId === args.toolId,
	);
	const annotations = tool ? resolveToolAnnotations(tool) : undefined;
	const config = tool?.config as ToolConfig | null | undefined;
	const standing = standingAccount && Boolean(config?.workspaceStandingAction);
	if (writing && (caller.actor.kind !== "user" || defaultAccount) && !standing)
		refuseConnectionCall();
	if (
		resource.providerId === "google-drive" &&
		annotations?.readOnlyHint !== true &&
		resource.providerAccess?.canWrite !== true
	)
		throw createError(ErrorCodes.FORBIDDEN, "This Drive resource is read-only");
	const auth = config?.auth;
	const routing = surface?.app.metadata?.mcpConfig;
	if (
		!surface ||
		!tool ||
		!config ||
		!["external", "mcp"].includes(config.transport ?? "") ||
		(writing
			? config.connectionReadOnly !== false ||
				annotations?.readOnlyHint !== false ||
				(standing
					? resource.providerAccess?.canWrite === false
					: resource.providerAccess?.canWrite !== true)
			: config.connectionReadOnly !== true ||
				annotations?.readOnlyHint !== true) ||
		annotations?.destructiveHint === true ||
		auth?.type !== "connection" ||
		auth.connectionId !== resource.providerId ||
		routing?.connectionProviderId !== resource.providerId ||
		(routing.connectionInstanceId ?? null) !== resource.connectionInstanceId ||
		routing.connectionScope !== resource.connectionScope
	)
		refuseConnectionCall();
	const scopes = z
		.array(z.string().trim().min(1))
		.max(50)
		.parse(JSON.parse(resource.requiredScopes));
	if (
		JSON.stringify([...new Set(auth.scopes ?? [])].sort()) !==
			JSON.stringify([...new Set(scopes)].sort()) ||
		resource.providerAccess?.canRead === false
	)
		refuseConnectionCall();
	// A reviewed binding pins each resource argument or explicitly names the
	// linked account as the target of a read.
	if (!standing) {
		const binding = PersonalResourceToolBindingSchema.parse(
			config.personalResourceBinding,
		);
		if (
			binding.resourceType !== resource.resourceType ||
			binding.operation !== (writing ? "write" : "read") ||
			(!("paths" in binding) &&
				(writing ||
					resource.resourceType !== "account" ||
					resource.connectionScope !== "tenant"))
		)
			refuseConnectionCall();
		if ("paths" in binding)
			for (const path of binding.paths)
				checkResourceBindingPath(
					args.arguments,
					path,
					resource.providerResourceId,
				);
	}
	// Refuse here: below, a card asks for approval and a replay uses one up.
	const addressProblem = uncallableAddress(config, args.arguments, {
		isDev: context.env.ENVIRONMENT === "development",
	});
	if (addressProblem)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`This tool cannot be called: ${addressProblem}. No approval was requested or used.`,
		);
	const resolveAccount = () =>
		defaultAccount
			? resolveWorkspaceDefaultAccount(context, resource)
			: resolveActingAccount(context.db, actingUserId, resource);
	const account = await resolveAccount();
	const access = await evaluateOwnAccess(context, actingUserId, resource);
	const receipt = observationReceipt(
		context,
		caller,
		resource,
		{ appSlug: surface.app.slug, toolId: tool.toolId, actingUserId, tediId },
		access,
	);
	const db = coreQueryDb(context.env);
	if (access.denied) {
		const message = ownAccessRefusal(resource.providerId, access.outcome);
		await createOsGadgetExecution(db, {
			...receipt,
			status: "denied",
			error: message,
			completedAt: new Date().toISOString(),
		});
		throw createError(ErrorCodes.FORBIDDEN, message);
	}
	const effectiveConfig = {
		...config,
		auth: {
			...auth,
			...(account.id ? { connectionInstanceId: account.id } : {}),
			credentialScope: resource.connectionScope,
		},
	};
	const { MCP_SERVICE, MCP_URL } = context.env;
	if (!MCP_SERVICE || !MCP_URL)
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"MCP service unavailable",
		);
	const { requestOwnerToolApproval } =
		await import("../rpc/routers/mcp-governance-owner-approval");
	const configHash = await sha256Hex(JSON.stringify(effectiveConfig));
	const target = {
		transport: config.transport ?? "",
		configHash,
		workspaceId: resource.workspaceId,
		connectionScope: resource.connectionScope,
		...(caller.kind === "app"
			? {
					gadgetId: caller.session.gadgetId,
					revisionId: caller.session.revisionId,
					slot: resource.slot,
				}
			: { conversationId: caller.conversationId, actor: caller.actor }),
		resourceHash: await canonicalDigest(resource),
		accountHash: await canonicalDigest(account),
	};
	const standingMeta =
		standing && caller.kind === "agent"
			? {
					workspaceId,
					resourceId: resource.id,
					configHash,
					accountHash: target.accountHash,
					actor: caller.actor,
					expiresAt: Date.now() + 60_000,
				}
			: undefined;
	const standingProof =
		standingMeta &&
		(await signWorkspaceStandingDispatch(context.env.SECRETS_MASTER_KEY, {
			...standingMeta,
			organizationId: resource.organizationId,
			toolName: tool.toolId,
			args: args.arguments,
		}));
	// On a write replay the gateway consumes the approval, after matching the
	// freshly checked target and configuration. Consuming here would spend it twice.
	const approval =
		standing || (writing && args.approvalRequestId)
			? undefined
			: await call(
					requestOwnerToolApproval,
					{
						organizationId: resource.organizationId,
						...(actingUserId ? { userId: actingUserId } : {}),
						appSlug: surface.app.slug,
						toolId: tool.toolId,
						target,
						args: args.arguments,
						...(args.approvalRequestId
							? { approvalRequestId: args.approvalRequestId }
							: {}),
					},
					{
						context: {
							...context,
							authType: "service-binding",
							workspaceConnectionRead:
								caller.kind === "agent" && !writing
									? { actor: caller.actor, toolRowId: tool.id }
									: undefined,
							headers: new Headers({ "X-Service-Binding": "true" }),
						},
					},
				);
	if (approval && !approval.approved)
		return JsonValueSchema.parse({ approval });
	await createOsGadgetExecution(db, { ...receipt, status: "running" });
	const receiptScope = {
		organizationId: resource.organizationId,
		executionId: receipt.id,
	};
	// The gateway resolves and checks live credentials; they never enter this adapter.
	const result = await requestFirstPartyMcp(
		{
			url: `${MCP_URL}/mcp`,
			clientName: "tedix-workspace-app",
			fetch: (url, init) => MCP_SERVICE.fetch(url, init),
			headers: {
				"X-Service-Binding": "true",
				"X-Tedix-Org-Id": resource.organizationId,
				"X-Tedix-Host": `${surface.app.slug}.${new URL(MCP_URL).hostname}`,
				...(actingUserId ? { "X-Tedix-Acting-User": actingUserId } : {}),
				...(tediId ? { "X-Tedix-Tedi-Id": tediId } : {}),
				"X-Tedix-Kernel": "true",
				"X-Tedix-Tedi-Scopes": writing
					? "connections.execute"
					: "connections.read",
			},
		},
		"tools/call",
		{
			name: tool.toolId,
			arguments: args.arguments,
			_meta: {
				...(standingMeta && standingProof
					? {
							"tedix/workspaceStandingAccess": {
								...standingMeta,
								proof: standingProof,
							},
						}
					: writing
						? {
								"com.tedix/approvalRequestId": args.approvalRequestId,
								"com.tedix/workspaceConnectionTarget": target,
							}
						: {}),
				"tedix/expectedToolConfig": configHash,
				...(account.id
					? {
							"tedix/expectedConnection": {
								providerId: resource.providerId,
								connectionInstanceId: account.id,
								scope: resource.connectionScope,
								scopes: auth.scopes ?? [],
							},
						}
					: { "tedix/expectedDefaultWorkspaceAccount": account }),
			},
		},
	)
		.then(async (reply) => {
			// Never deliver a read across a disconnect or a replacement grant.
			// Writes may already have taken effect and must retain their receipt.
			if (!writing && !(isRecord(reply) && reply.isError === true)) {
				const current = await resolveAccount();
				if ((await canonicalDigest(current)) !== target.accountHash)
					refuseConnectionCall();
			}
			return reply;
		})
		.catch(async (error: unknown) => {
			await settleOsAppCallExecution(db, {
				...receiptScope,
				status: "failed",
				error: "Connection read failed",
			});
			// The request may have reached the provider before the reply was lost.
			if (writing) throw new WorkspaceConnectionWriteUnconfirmed();
			throw error;
		});
	const failed =
		typeof result === "object" &&
		result !== null &&
		(result as { isError?: unknown }).isError === true;
	const notDispatched =
		failed &&
		isRecord(result._meta) &&
		result._meta[NOT_DISPATCHED_META_KEY] === true;
	await settleOsAppCallExecution(db, {
		...receiptScope,
		status: failed ? "failed" : "completed",
		...(failed
			? {
					error: notDispatched
						? "Refused before the provider was called"
						: "Provider reported an error",
				}
			: {}),
	});
	if (failed && isRecord(result._meta)) {
		// The gateway emits recovery for pre-dispatch 404 and 422 only. Its
		// separate missing marker distinguishes absence from renewed consent.
		const recovery = readConnectionRecovery(
			result._meta["tedix/connectionRecovery"],
		);
		if (
			recovery &&
			recovery.connectionInstanceId === account.id &&
			recovery.providerId === resource.providerId &&
			recovery.scope === resource.connectionScope &&
			result._meta[CREDENTIAL_MISSING_META_KEY] !== true
		)
			throw new WorkspaceConnectionNotConnected(
				"Reconnect the account before using this source.",
				account.id,
			);
	}
	if (writing && notDispatched)
		throw createError(
			ErrorCodes.FORBIDDEN,
			`Tedix refused this change before it reached the account, so nothing was written. ${refusalText(result.content)}`.trim(),
		);
	if (writing && failed) throw new WorkspaceConnectionWriteUnconfirmed();
	// Retain human-required protocol results; never answer elicitation or open consent.
	return JsonValueSchema.parse(result);
}

/** The gateway's own words for a refused call. */
function refusalText(content: unknown): string {
	return (Array.isArray(content) ? content : [])
		.map((block) =>
			isRecord(block) && typeof block.text === "string" ? block.text : "",
		)
		.join(" ")
		.slice(0, 500);
}
