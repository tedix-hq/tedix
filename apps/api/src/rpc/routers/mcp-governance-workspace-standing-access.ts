import { evaluateTenantPolicyPredicate } from "@tedix/api-contract/utils/tenant-policy-predicate";
import { findWorkspaceConnectionGrant } from "@tedix/db/queries/mcp-grants";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { readWorkspaceRuntimeRole } from "@tedix/db/queries/os-workspace-access/roles";
import { sha256Hex, timingSafeEqual } from "@tedix/worker-kit/crypto";
import { canonicalDigest } from "../../lib/blueprint-digest";
import {
	resolveActingAccount,
	resolveWorkspaceDefaultAccount,
} from "../../services/os-app-connection-account";
import { requireWorkspaceConnectionReader } from "../../services/workspace-connection-read";
import { workspaceDocumentRuntime } from "../../services/workspace-document-owner";
import {
	readWorkspaceStandingAction,
	signWorkspaceStandingDispatch,
} from "../../services/workspace-standing-access";
import { assertGatewayOrganization, serviceOs } from "./mcp-governance-context";

export const resolveWorkspaceStandingAccess =
	serviceOs.resolveWorkspaceStandingAccess.handler(
		async ({ context, input }) => {
			await assertGatewayOrganization(context, input.organizationId);
			const scope = {
				organizationId: input.organizationId,
				workspaceId: input.workspaceId,
			};
			const denied = { grantId: null };
			const { proof, ...dispatch } = input;
			const now = Date.now();
			if (
				input.expiresAt <= now ||
				input.expiresAt > now + 60_000 ||
				!timingSafeEqual(
					proof,
					await signWorkspaceStandingDispatch(
						context.env.SECRETS_MASTER_KEY,
						dispatch,
					),
				)
			)
				return denied;
			const workspace = await getOsWorkspace(context.db, scope);
			if (
				workspace?.status !== "active" ||
				workspace.highestApprovalMode !== "auto"
			)
				return denied;
			const actor = input.actor;
			if (actor.kind === "user") {
				await requireWorkspaceConnectionReader(context.db, scope, actor.id);
			} else if (actor.kind === "tedi") {
				const role = await readWorkspaceRuntimeRole(context.db, scope, {
					actorKind: "tedi",
					actorId: actor.tediId,
				});
				if (role !== "build") return denied;
			} else return denied;
			const resource = await workspaceDocumentRuntime().outputQuery(scope, {
				op: "resources",
				query: {
					operation: "get",
					params: { ...scope, resourceId: input.resourceId },
				},
			});
			if (
				!resource ||
				resource.status !== "active" ||
				resource.resourceType !== "account" ||
				resource.connectionScope !== "tenant" ||
				resource.providerAccess?.canWrite === false
			)
				return denied;
			const action = await readWorkspaceStandingAction(
				context,
				resource,
				input.toolName,
			);
			if (
				!action ||
				evaluateTenantPolicyPredicate(action.arguments, input.args) !== "match"
			)
				return denied;
			const account = resource.connectionInstanceId
				? await resolveActingAccount(context.db, null, resource)
				: await resolveWorkspaceDefaultAccount(context, resource);
			const config = {
				...action.config,
				auth: {
					...action.config.auth,
					...(account.id ? { connectionInstanceId: account.id } : {}),
					credentialScope: "tenant",
				},
			};
			const [accountRevisionDigest, configHash] = await Promise.all([
				canonicalDigest(account),
				sha256Hex(JSON.stringify(config)),
			]);
			if (
				accountRevisionDigest !== input.accountHash ||
				configHash !== input.configHash
			)
				return denied;
			const grant = await findWorkspaceConnectionGrant(
				context.db,
				{ ...scope, resourceId: resource.id, accountRevisionDigest },
				action,
			);
			return { grantId: grant?.id ?? null };
		},
	);
