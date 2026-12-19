import { deriveHkdfHmacKey, hmacSha256 } from "@tedix/worker-kit/crypto";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { OWNER_HOST_SESSION_HEADER } from "@tedix/api-contract/contracts/external-agent-session-schemas";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	forbiddenPersonalToolArguments,
	GMAIL_PRIVATE_READ_ENDPOINT,
	personalResourceScopesCover,
	reviewedPersonalResourceReadScopes,
} from "@tedix/api-contract/utils/personal-resource-tool-binding";
import { consumeOwnerToolApproval } from "@tedix/db/queries/owner-tool-approvals/consumption";
import {
	findPersonalConnectionReadApproval,
	getApprovalAnchor,
} from "@tedix/db/queries/owner-tool-approvals/lookup";
import { createApprovalRequest } from "@tedix/db/queries/approvals/create";
import { getConnectionInstance } from "@tedix/db/queries/connection-instances";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { getToolByAppAndToolIdForOrganization } from "@tedix/db/queries/tools/app-tools";
import { buildSurfaceUrl } from "@tedix/tenant-directory";
import { platformDomain } from "@tedix/worker-kit/platform-hosts";
import { canonicalDigest } from "../../../lib/blueprint-digest";
import { bindForwardedOwnerHostSession } from "../../owner-host-session-binding";
import { createError, ErrorCodes, type BaseContext } from "../../orpc";
import { fetchNamedConnection } from "./connection-candidates";

/** Only an owner-host can ask for one read. A browser decision cannot change standing policy. */
export async function resolvePersonalReadApproval(
	context: BaseContext,
	input: {
		organizationId: string;
		organizationSlug: string;
		providerId: string;
		connectionInstanceId: string;
		userId?: string;
		delegatedToolUse?: { appId: string; arguments: JsonValue };
	},
) {
	const {
		organizationId,
		providerId,
		connectionInstanceId,
		userId,
		delegatedToolUse,
	} = input;
	const toolId = context.headers.get("X-Tedix-Mcp-Tool-Id");
	if (
		context.authType !== "service-binding" ||
		context.serviceBindingPrincipal !== "mcp-edge" ||
		context.tediId ||
		context.externalAgentPrincipalId ||
		!context.headers.has(OWNER_HOST_SESSION_HEADER) ||
		!userId ||
		userId !== context.gatewayEndUserId ||
		!delegatedToolUse ||
		!toolId
	)
		return null;
	const [member, account, tool] = await Promise.all([
		getMemberByUserId(context.db, organizationId, userId),
		getConnectionInstance(
			context.db,
			{ userId },
			connectionInstanceId,
			providerId,
		),
		getToolByAppAndToolIdForOrganization(context.db, {
			organizationId,
			appId: delegatedToolUse.appId,
			toolId,
		}),
	]);
	await bindForwardedOwnerHostSession(context, organizationId, member);
	const config = tool?.config;
	const auth = isRecord(config?.auth) ? config.auth : undefined;
	const providerToolName = config?.mcpToolName;
	const scopes = reviewedPersonalResourceReadScopes(
		providerId,
		providerToolName,
	);
	if (
		!account ||
		!account.tokenSub ||
		!account.tokenIds.length ||
		!tool?.enabled ||
		tool.writeCapability !== "read" ||
		config?.transport !== "mcp" ||
		config.mcpServerUrl !== GMAIL_PRIVATE_READ_ENDPOINT ||
		providerId !== "google-gmail" ||
		auth?.type !== "connection" ||
		auth.connectionId !== providerId ||
		providerToolName !== context.headers.get("X-Tedix-Gmail-Read-Tool") ||
		typeof providerToolName !== "string" ||
		!scopes ||
		forbiddenPersonalToolArguments(
			providerId,
			providerToolName,
			delegatedToolUse.arguments,
		)
	)
		return null;

	// The named mailbox owner can authorize one reviewed call. The regular
	// credential resolver still enforces the standing consumer allowlists.
	const owner = { userId };
	const masterKey = context.env.SECRETS_MASTER_KEY;
	if (!masterKey) return null;
	const key = await deriveHkdfHmacKey(
		masterKey,
		"tedix:personal-mailbox-approval:v1",
	);
	const binding = await canonicalDigest({
		organizationId,
		userId,
		sessionId: context.ownerHostSessionId,
		providerId,
		connectionInstanceId,
		tokenSub: account.tokenSub,
		tokenIds: account.tokenIds,
		appId: delegatedToolUse.appId,
		toolId,
		config,
		arguments: delegatedToolUse.arguments,
	});
	const fingerprint = Array.from(await hmacSha256(key, binding), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
	const now = new Date();
	const approval = await findPersonalConnectionReadApproval(context.db, {
		organizationId,
		fingerprint,
		now: now.toISOString(),
	});
	if (approval?.status === "approved") {
		if (approval.resolvedBy !== `user:${userId}`)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the mailbox owner can approve this read",
			);
		const token = await fetchNamedConnection(
			context,
			owner,
			providerId,
			connectionInstanceId,
			undefined,
			delegatedToolUse,
		);
		if (
			!token ||
			!token.id ||
			!account.tokenIds.includes(token.id) ||
			token.tokenSub !== account.tokenSub ||
			token.reconnectNeeded ||
			!personalResourceScopesCover(token.scopes ?? [], scopes)
		)
			throw createError(
				ErrorCodes.UNPROCESSABLE_CONTENT,
				"Reconnect the selected mailbox with read access",
			);
		if (
			!(await consumeOwnerToolApproval(context.db, {
				id: approval.id,
				organizationId,
				fingerprint,
				actionType: "connection.personal_read",
				now: new Date().toISOString(),
			}))
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"This read approval has already been used or expired",
			);
		return {
			accessToken: token.accessToken,
			scopes,
			selectedCredential: {
				scope: "user" as const,
				organizationId,
				providerId,
				userId,
				connectionInstanceId,
			},
		};
	}
	if (approval?.status === "rejected")
		throw createError(
			ErrorCodes.FORBIDDEN,
			"The mailbox owner declined this read",
		);
	const origin = buildSurfaceUrl("os", input.organizationSlug, {
		platformDomain: platformDomain(context.env),
	});
	if (!origin) return null;
	const id = approval?.id ?? crypto.randomUUID();
	if (!approval) {
		const anchor = await getApprovalAnchor(context.db, organizationId, userId);
		if (!anchor) return null;
		await createApprovalRequest(context.db, {
			id,
			orgId: organizationId,
			tediId: anchor.id,
			actionType: "connection.personal_read",
			description: `Allow this agent to read ${account.label} for this request?`,
			payload: {
				kind: "personal_connector_read",
				fingerprint,
				approverUserId: userId,
				appSlug: providerId,
				toolId,
			},
			createdAt: now.toISOString(),
			expiresAt: new Date(now.getTime() + 15 * 60 * 1000).toISOString(),
		});
	}
	throw createError(
		ErrorCodes.CONFLICT,
		`The mailbox owner must approve this read at ${new URL(`/work?tab=needs-you&type=approvals&approval=${id}`, origin)}. Retry the same call after approval.`,
	);
}
