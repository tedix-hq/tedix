import {
	createMachineProviderProbeResult,
	createMachineProviderProbeAuthorization,
	consumeMachineProviderProbeAuthorization,
} from "@tedix/db/queries/provider-probe-receipts";
import { resolveAuthorizedExternalAgentMcpSession } from "@tedix/db/queries/external-agent-identity/mcp-credentials";
import { canonicalDigest } from "../../lib/blueprint-digest";
import {
	McpServiceTimeoutError,
	withMcpServiceDeadline,
} from "../../lib/mcp-service-deadline";
import { createError, ErrorCodes } from "../orpc";
import { requireOrgId } from "../org-scope";
import { isActiveOwnerOrAdmin } from "../org-membership";
import { readGatewayAgentIdentityHeaders } from "../gateway-identity-headers";
import { serviceOs, assertGatewayOrganization } from "./mcp-governance-context";
import { currentProbeProfile } from "./profile-mount-identity";

export const recordMachineProviderProbe =
	serviceOs.recordMachineProviderProbe.handler(async ({ input, context }) => {
		// withServiceAuth does not copy these headers; withAuth does.
		readGatewayAgentIdentityHeaders(context);
		await assertGatewayOrganization(context, input.organizationId);
		if (
			context.authType !== "service-binding" ||
			context.externalAgentPrincipalId !== input.principalId ||
			context.externalAgentSessionId !== input.sessionId ||
			context.externalAgentClientRecordId !== input.clientRecordId
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Machine proof must match the gateway-verified caller",
			);
		const active = await resolveAuthorizedExternalAgentMcpSession(context.db, {
			organizationId: input.organizationId,
			principalId: input.principalId,
			sessionId: input.sessionId,
			clientRecordId: input.clientRecordId,
			now: new Date().toISOString(),
		});
		const profile = await currentProbeProfile(
			context,
			input.organizationId,
			input.profileId,
		);
		if (
			!active ||
			active.credential.mcpServerId !== input.mcpServerId ||
			!profile ||
			profile.profileDigest !== input.profileDigest ||
			!(await isActiveOwnerOrAdmin(
				context,
				input.organizationId,
				profile.createdBy,
			))
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Machine session or reviewed profile is unavailable",
			);
		const receiptId = crypto.randomUUID();
		await createMachineProviderProbeResult(context.db, {
			id: receiptId,
			organizationId: input.organizationId,
			principalId: input.principalId,
			sessionId: input.sessionId,
			clientRecordId: input.clientRecordId,
			clientId: input.clientId,
			mcpServerId: input.mcpServerId,
			profileId: profile.id,
			profileDigest: profile.profileDigest,
			argsDigest: await canonicalDigest(input.exampleArgs),
			accountRevisionDigest: input.accountRevisionDigest,
			expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
		});
		return { receiptId };
	});

export const prepareMachineIdentityProbe =
	serviceOs.prepareMachineIdentityProbe.handler(async ({ input, context }) => {
		// withServiceAuth does not copy these headers; withAuth does.
		readGatewayAgentIdentityHeaders(context);
		const organizationId = requireOrgId(context);
		const principalId = context.externalAgentPrincipalId,
			sessionId = context.externalAgentSessionId,
			clientRecordId = context.externalAgentClientRecordId;
		const clientId = context.headers.get(
				"X-Tedix-External-Agent-OAuth-Client-Id",
			),
			mcpServerId = context.headers.get("X-Tedix-External-Agent-Mcp-Server-Id");
		if (
			context.authType !== "service-binding" ||
			context.serviceBindingAuthorization?.source !== "mcp-tool" ||
			!principalId ||
			!sessionId ||
			!clientRecordId ||
			!clientId ||
			!mcpServerId ||
			clientId.length > 300 ||
			mcpServerId.length > 300 ||
			!context.tediScopes?.includes("connections.execute")
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"A verified machine tool caller with connections.execute is required",
			);
		const active = await resolveAuthorizedExternalAgentMcpSession(context.db, {
			organizationId,
			principalId,
			sessionId,
			clientRecordId,
			now: new Date().toISOString(),
		});
		const profile = await currentProbeProfile(
			context,
			organizationId,
			input.profileId,
		);
		if (
			!active ||
			active.credential.mcpServerId !== mcpServerId ||
			!profile ||
			!(await isActiveOwnerOrAdmin(context, organizationId, profile.createdBy))
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Machine session or reviewed profile is unavailable",
			);
		const receiptId = crypto.randomUUID();
		await createMachineProviderProbeAuthorization(context.db, {
			id: receiptId,
			organizationId,
			principalId,
			sessionId,
			clientRecordId,
			clientId,
			mcpServerId,
			profileId: profile.id,
			profileDigest: profile.profileDigest,
			argsDigest: await canonicalDigest(input.exampleArgs),
			expiresAt: new Date(Date.now() + 30_000).toISOString(),
		});
		const result = await withMcpServiceDeadline(async (signal) => {
			const response = await context.env.MCP_SERVICE.fetch(
				new Request(
					"https://mcp.internal/_internal/tenant-tool-policy/probe-machine",
					{
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							"X-Service-Binding": "true",
						},
						body: JSON.stringify({
							organizationId,
							receiptId,
							exampleArgs: input.exampleArgs,
						}),
						signal,
					},
				),
			);
			if (!response.ok) return null;
			try {
				const body: unknown = await response.json();
				return body;
			} catch {
				return null;
			}
		}).catch((error: unknown) => {
			if (error instanceof McpServiceTimeoutError) return null;
			throw error;
		});
		if (
			result === null ||
			typeof result !== "object" ||
			!("receiptId" in result) ||
			typeof result.receiptId !== "string" ||
			!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
				result.receiptId,
			)
		)
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"The machine identity could not be verified",
			);
		return { receiptId: result.receiptId };
	});

export const redeemMachineIdentityProbe =
	serviceOs.redeemMachineIdentityProbe.handler(async ({ input, context }) => {
		await assertGatewayOrganization(context, input.organizationId);
		const receipt = await consumeMachineProviderProbeAuthorization(context.db, {
			id: input.receiptId,
			organizationId: input.organizationId,
			argsDigest: await canonicalDigest(input.exampleArgs),
			now: new Date().toISOString(),
		});
		if (!receipt)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Machine probe authorization expired or was already used",
			);
		const active = await resolveAuthorizedExternalAgentMcpSession(context.db, {
			organizationId: input.organizationId,
			principalId: receipt.principalId,
			sessionId: receipt.sessionId,
			clientRecordId: receipt.clientRecordId,
			now: new Date().toISOString(),
		});
		const profile = await currentProbeProfile(
			context,
			input.organizationId,
			receipt.profileId,
		);
		if (
			!active ||
			active.credential.mcpServerId !== receipt.mcpServerId ||
			!profile ||
			profile.profileDigest !== receipt.profileDigest ||
			!(await isActiveOwnerOrAdmin(
				context,
				input.organizationId,
				profile.createdBy,
			))
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Machine session or reviewed profile changed",
			);
		return {
			principalId: receipt.principalId,
			sessionId: receipt.sessionId,
			clientRecordId: receipt.clientRecordId,
			clientId: receipt.clientId,
			mcpServerId: receipt.mcpServerId,
			profileId: receipt.profileId,
			exampleArgs: input.exampleArgs,
		};
	});
