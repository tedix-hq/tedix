import { resolveAuthorizedExternalAgentMcpSession } from "@tedix/db/queries/external-agent-identity/mcp-credentials";
import { getExternalAgentPrincipal } from "@tedix/db/queries/external-agent-identity/principal-reads";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { machineOwner } from "../../services/machine-owner";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { verifiedExternalAgent } from "./work-items-external-agent-session";
import { verifiedActiveUserMembership } from "./work-items-user-membership";

/**
 * The account behind a runner: the person whose sign-in the runner uses. A
 * health report stores it, and a claim must come from the same account. An
 * agent session counts as the person who owns or created it, so a runner's
 * health reports and its claims match whichever of the two it sends them as.
 * Returns null for a caller that is no such account.
 */
export async function machineReporterAccount(
	context: BaseContext,
	orgId: string,
): Promise<string | null> {
	const external = await verifiedExternalAgent(context, orgId);
	if (external) {
		const principal = await getExternalAgentPrincipal(context.db, {
			organizationId: orgId,
			principalId: external.executor.id,
		});
		if (!principal) return null;
		if (principal.credentialBindingType === "owner_user")
			return `user:${principal.credentialBindingId}`;
		if (principal.createdByType === "user")
			return `user:${principal.createdById}`;
		return `external_agent:${principal.id}`;
	}
	if (context.tediId) return null;
	if (context.authType === "user" && typeof context.user?.sub === "string") {
		const membership = await verifiedActiveUserMembership(context, orgId);
		return `user:${membership.userId}`;
	}
	return null;
}

/**
 * An enrolled runner can inspect or end grants on its own Mac through the
 * corresponding MCP tool. The enrollment records who enrolled it and which
 * Mac it was for; neither is authority without a live session and current
 * ownership of that Mac. The runner does not inherit the enrollee's org role.
 */
export async function requireMachineGrantRunner(
	context: BaseContext,
	orgId: string,
	tool: "list_machine_grants" | "revoke_machine_grant",
) {
	const denied = () =>
		createError(
			ErrorCodes.FORBIDDEN,
			"Machine grant access requires the Mac owner's active enrolled runner",
		);
	const scope =
		tool === "list_machine_grants" ? "mcp:work.read" : "mcp:work.write";
	const toolId = context.serviceBindingAuthorization?.toolId;
	const principalId = context.externalAgentPrincipalId;
	const sessionId = context.externalAgentSessionId;
	const clientRecordId = context.externalAgentClientRecordId;
	if (
		context.authType !== "service-binding" ||
		context.serviceBindingPrincipal !== "mcp-edge" ||
		context.tediId ||
		(toolId !== tool && toolId !== `tedix__${tool}`) ||
		!(context.exchangedToken?.scopes ?? context.tediScopes)?.includes(scope) ||
		!principalId ||
		!sessionId ||
		!clientRecordId
	)
		throw denied();

	const session = await resolveAuthorizedExternalAgentMcpSession(context.db, {
		organizationId: orgId,
		principalId,
		sessionId,
		clientRecordId,
		now: new Date().toISOString(),
	});
	const principal = session?.principal;
	const name = principal?.metadata.machineName;
	if (
		principal?.credentialBindingType !== "aih_m2m" ||
		principal.createdByType !== "user" ||
		principal.metadata.provisionedBy !== "tedix-cli" ||
		typeof name !== "string" ||
		!name.trim()
	)
		throw denied();

	const machine = name.trim().toLowerCase();
	const [enroller, owner] = await Promise.all([
		getMemberByUserId(context.db, orgId, principal.createdById),
		machineOwner(context, orgId, machine),
	]);
	if (
		enroller?.status !== "active" ||
		enroller.kind !== "human" ||
		!owner ||
		owner.id !== enroller.userId
	)
		throw denied();
	return { machine, id: principal.id };
}
