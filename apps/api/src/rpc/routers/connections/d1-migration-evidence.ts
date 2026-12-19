import { getPolicyPackBySlugForOrganization } from "@tedix/db/queries/control-plane/definitions";
import { hasActiveCapabilityLink } from "@tedix/db/queries/capability-links";
import { getOrgSecret } from "@tedix/db/queries/organization-secrets";
import { getAuthoritativeWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-authority";
import {
	getWorkItemEvidence,
	submitWorkItemEvidence,
} from "@tedix/db/queries/work-items/evidence";
import { WorkFactoryError } from "@tedix/db/queries/work-items/factory-state";
import { toJsonRecord } from "@tedix/db/utils/json";
import { decryptSecret } from "@tedix/db/utils/secrets-encryption";
import { hasScope } from "@tedix/mcp-shared/auth/scopes";
import {
	archiveObjectPath,
	D1_MIGRATION_EVIDENCE_POLICY,
	D1MigrationEvidencePolicy,
	readMigrationEvidence,
} from "../../../services/d1-migration-evidence";
import { createError, ErrorCodes } from "../../orpc";
import { withAuthorization } from "../../orpc-authorization";
import { withOrg } from "../../org-scope";
import { verifiedExternalAgent } from "../work-items-external-agent-session";
import { mcpOrAuthOs } from "./policy-resolution";

export const readD1MigrationEvidence = mcpOrAuthOs.readD1MigrationEvidence
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Only an MCP runner with the operation grant and the configured Check's active Attempt may read production evidence.",
			},
			"connections.read",
		),
	)
	.use(withOrg)
	.handler(async ({ context, input }) => {
		if (
			context.authType !== "service-binding" ||
			context.serviceBindingPrincipal !== "mcp-edge" ||
			context.serviceBindingAuthorization?.source !== "mcp-tool" ||
			!hasScope(context.tediScopes ?? [], "connections.read")
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"An authenticated Connect tool call is required",
			);

		const { db, organizationId } = context;
		const agent = await verifiedExternalAgent(context, organizationId);
		if (
			!agent ||
			agent.ownerBound ||
			!(await hasActiveCapabilityLink(db, {
				organizationId,
				slug: "production-read",
				entityKind: agent.executor.type,
				entityId: agent.executor.id,
			}))
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"The runner requires the production-read capability",
			);

		const revision = await getPolicyPackBySlugForOrganization(
			db,
			organizationId,
			{
				scope: "organization",
				slug: `${D1_MIGRATION_EVIDENCE_POLICY}-${organizationId}`,
			},
		);
		const policy = D1MigrationEvidencePolicy.safeParse(
			revision?.definition[D1_MIGRATION_EVIDENCE_POLICY],
		);
		if (revision?.status !== "active" || !policy.success)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"D1 migration evidence is not configured for this organization",
			);
		const { checkWorkItemId, archiveWorkItemId, archiveEvidenceId } =
			policy.data;
		const fence = {
			orgId: organizationId,
			workItemId: checkWorkItemId,
			attemptId: input.attemptId,
			externalSessionKey: agent.externalSessionKey,
		};
		const staleAttempt = () =>
			createError(
				ErrorCodes.FORBIDDEN,
				"The configured Check requires this runner's active admitted Attempt",
			);
		try {
			const attempt = await getAuthoritativeWorkItemAttempt(db, {
				...fence,
				executor: agent.executor,
				sessionId: agent.executor.sessionId,
			});
			if (!attempt.admissionId) throw staleAttempt();
		} catch (error) {
			if (error instanceof WorkFactoryError && error.code === "STALE_ATTEMPT")
				throw staleAttempt();
			throw error;
		}

		const archive = await getWorkItemEvidence(db, {
			orgId: organizationId,
			workItemId: archiveWorkItemId,
			evidenceId: archiveEvidenceId,
		});
		const archivePath =
			archive?.claimKey === "archive_parity" && archiveObjectPath(archive.uri);
		const masterKey = context.env.SECRETS_MASTER_KEY;
		if (!archivePath || !masterKey)
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"The pinned archive or provider credentials are unavailable",
			);

		const loadToken = async (name: string) => {
			const secret = await getOrgSecret(db, organizationId, name);
			if (!secret) throw new Error("Missing provider credential");
			return decryptSecret(masterKey, organizationId, secret.encryptedValue);
		};
		let reading: Awaited<ReturnType<typeof readMigrationEvidence>>;
		try {
			const [d1Token, r2Token] = await Promise.all([
				loadToken(policy.data.d1CredentialRef),
				loadToken(policy.data.r2CredentialRef),
			]);
			reading = await readMigrationEvidence({
				policy: policy.data,
				archivePath,
				d1Token,
				r2Token,
			});
		} catch {
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"Could not read the configured D1 ledgers and EU archive",
			);
		}
		const observedAt = new Date().toISOString();
		const receipt = {
			...reading,
			policyRevisionId: revision.id,
			workItemId: checkWorkItemId,
			attemptId: input.attemptId,
			actorId: agent.executor.id,
			observedAt,
		};
		try {
			const evidence = await submitWorkItemEvidence(db, {
				...fence,
				claimKey: "production_d1_migration_read",
				kind: "test_report",
				label: "Connect read of D1 migration ledgers and EU archive",
				uri: archive.uri,
				digest: reading.archive.sha256,
				submittedBy: agent.executor,
				submittedAt: observedAt,
				metadata: toJsonRecord(receipt),
			});
			return { ...receipt, evidenceId: evidence.id };
		} catch (error) {
			if (error instanceof WorkFactoryError && error.code === "STALE_ATTEMPT")
				throw staleAttempt();
			throw error;
		}
	});
