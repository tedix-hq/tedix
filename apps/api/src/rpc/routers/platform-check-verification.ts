import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { PlatformCheckGrantSchema } from "@tedix/api-contract/schemas/platform-check-verification";
import { resolveToolAnnotations } from "@tedix/api-contract/schemas/tool-policy-metadata";
import { insertAuditEvent } from "@tedix/db/queries/audit/write";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { listToolsForSchemaSyncScoped } from "@tedix/db/queries/tools/schema-sync";
import { getAuthoritativeWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-authority";
import { WorkFactoryError } from "@tedix/db/queries/work-items/factory-state";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { requireOrgId } from "../org-scope";
import { withAuthorization } from "../orpc-authorization";
import { os } from "./dispatcher-health-os";
import { verifiedExternalAgent } from "./work-items-external-agent-session";

const endpoints = [
	"tedis/decommission",
	"tediEmail/provisionAddress",
	"waitlist/updateWaitlistStatus",
	"descopeAih/repairDevtoolDcrClients",
	"repositoryObserver/rewriteCommitAliases",
	"tenantMembership/remove",
];

function readGrant(env: CloudflareEnv) {
	const { PLATFORM_CHECK_VERIFICATION_GRANT } = env as CloudflareEnv & {
		PLATFORM_CHECK_VERIFICATION_GRANT?: string;
	};
	try {
		const grant = PlatformCheckGrantSchema.safeParse(
			JSON.parse(PLATFORM_CHECK_VERIFICATION_GRANT ?? "null"),
		);
		return grant.success ? grant.data : undefined;
	} catch {
		return undefined;
	}
}

export const readPlatformCheckFixture = os.readPlatformCheckFixture
	.use(withAuthorization("tedis:read", "work:read"))
	.handler(async ({ context, input }) => {
		const organizationId = requireOrgId(context);
		const grant = readGrant(context.env);
		const denied = () =>
			baseErrorConstructors.FORBIDDEN({
				message:
					"No platform verification fixture is granted to this Check Attempt.",
			});
		if (
			!grant ||
			grant.organizationId !== organizationId ||
			grant.checkWorkItemId !== input.checkWorkItemId ||
			grant.testOrganizationId === organizationId ||
			Date.parse(grant.expiresAt) <= Date.now()
		)
			throw denied();

		const agent = await verifiedExternalAgent(context, organizationId);
		if (!agent || agent.ownerBound) throw denied();
		const check = await getWorkItemById(
			context.db,
			input.checkWorkItemId,
			organizationId,
		);
		if (
			check?.metadata?.reviewStep !== "check" ||
			!check.reviewOfWorkItemId ||
			check.disposition !== "accepted" ||
			check.version !== grant.checkWorkVersion
		)
			throw denied();

		const attempt = await getAuthoritativeWorkItemAttempt(context.db, {
			orgId: organizationId,
			workItemId: check.id,
			attemptId: input.attemptId,
			executor: agent.executor,
			sessionId: agent.executor.sessionId,
			externalSessionKey: agent.externalSessionKey,
		}).catch((error: unknown) => {
			if (error instanceof WorkFactoryError && error.code === "STALE_ATTEMPT")
				throw denied();
			throw error;
		});
		if (!attempt.admissionId || attempt.runtimeState !== "running")
			throw denied();

		const target = await getOrganizationById(
			context.db,
			grant.testOrganizationId,
		);
		if (!target) throw denied();

		const { resolveTedixAdminAppId } =
			await import("../../services/tool-projection-sync");
		const appId = await resolveTedixAdminAppId(context.db);
		const rows = await listToolsForSchemaSyncScoped(context.db, appId, {
			endpoints,
		});
		const tools = endpoints.map((endpoint) => {
			const [row, duplicate] = rows.filter(
				(row) =>
					row.enabled &&
					row.config?.transport === "rpc" &&
					row.config.endpoint === endpoint,
			);
			if (!row || duplicate)
				throw baseErrorConstructors.SERVICE_UNAVAILABLE({
					message:
						"The platform Check fixture's projected tools are incomplete or ambiguous.",
				});
			return {
				toolId: row.toolId,
				inputSchema: row.inputSchema,
				annotations: resolveToolAnnotations(row) ?? null,
			};
		});
		const { readUsageResets } = await import("./billing/usage-resets");
		const resets = await readUsageResets(context, target.id, new Date());
		const billing = {
			organizationId: target.id,
			availableCount: resets.available.length,
			historyCount: resets.history.length,
		};
		const auditId = await insertAuditEvent(context.db, {
			organizationId,
			actorId: agent.executor.id,
			actorType: "external_agent",
			action: "platform.check_fixture_read",
			resourceType: "work_item",
			resourceId: check.id,
			metadata: {
				checkWorkVersion: check.version,
				attemptId: attempt.id,
				sessionId: agent.executor.sessionId,
				...billing,
				toolIds: tools.map((tool) => tool.toolId),
			},
		});
		return { auditId, tools, billing };
	});
