import { resolveOrganizationHostname } from "@tedix/db/queries/organization-domains";
import { withTransientD1ReadRetry } from "@tedix/db/utils/d1-retry";
import { implement } from "@orpc/server";
import type * as z from "zod";
import { osTenantContract } from "@tedix/api-contract/contracts/os-tenant";
import {
	getOrganizationById,
	getOrganizationBySlug,
} from "@tedix/db/queries/organizations/records";
import { isOrganizationOffboarding } from "@tedix/db/queries/organizations/policy";
import { PersonalAgentDiscoveryConfigSchema } from "@tedix/api-contract/schemas/organization-discovery";
import { type BaseContext } from "../orpc";
import { withServiceAuth } from "../service-auth";
import {
	personalAgentResource,
	verifySignedOutPersonalAgentSession,
} from "../../services/personal-agent-session";
import { personalAgentInterfaces } from "../../services/personal-agent-interfaces";
import {
	personalAgentOperation,
	settlePersonalAgentOperationAttempt,
} from "../../services/personal-agent-operation";
import { personalAgentConversation } from "../../services/personal-agent-conversation";
import {
	poppyDirectSignInScopes,
	poppyResourceScopes,
} from "../../services/poppy-issuer";
import { poppyIssuerUrl } from "../../services/poppy-issuer-config";
import { osAudit } from "../os-audit";
import { OS_TENANT_AUDIT } from "../os-audit-tenant";

/**
 * OS tenant resolution for the `tedix-os` edge router.
 *
 * Service-binding only: the endpoint answers routing context ("may this slug
 * be served the shell?"), never authorization — every data request re-derives
 * the caller's organization from its own identity. Provisioning is the
 * explicit `features.os` flag on the organization, so activating a
 * tenant OS is a data-plane action with no DNS, cert, route, or deploy step.
 */
const osTenantOs = implement(osTenantContract).$context<BaseContext>();
const service = osTenantOs.use(withServiceAuth).use(osAudit(OS_TENANT_AUDIT));

/** D1 can refuse a read for a moment under load; the same read soon succeeds. */
function readTenant<T>(label: string, read: () => Promise<T>): Promise<T> {
	return withTransientD1ReadRetry(`os_tenant.${label}`, read, {
		attempts: 4,
		delayMs: 150 + Math.floor(Math.random() * 150),
		timeoutMs: 3000,
	});
}

const resolve = service.resolve.handler(async ({ input, context }) => {
	const organization = await readTenant("resolve", () =>
		getOrganizationBySlug(context.db, input.slug),
	);
	const provisioned = organization?.features?.os === true;
	return {
		provisioned,
		...(provisioned && organization?.metadata?.identityProvider?.kind === "oidc"
			? { identityProvider: "oidc" as const }
			: {}),
		organizationId: provisioned && organization ? organization.id : null,
		descopeTenantId:
			provisioned && organization
				? (organization.descopeTenantId ?? null)
				: null,
	};
});

const resolveHostname = service.resolveHostname.handler(
	async ({ input, context }) => {
		const row = await readTenant("resolve_hostname", () =>
			resolveOrganizationHostname(context.db, input.hostname),
		);
		return {
			provisioned: Boolean(row),
			slug: row?.slug ?? null,
			organizationId: row?.organizationId ?? null,
			descopeTenantId: row?.descopeTenantId ?? null,
			...(row?.metadata?.identityProvider?.kind === "oidc"
				? { identityProvider: "oidc" as const }
				: {}),
		};
	},
);
/** List an extension only when the organization configured something that uses it. */
function poppyExtensions(
	config: z.infer<typeof PersonalAgentDiscoveryConfigSchema>,
) {
	const content = config.companyAgent?.messageContent;
	const has = (items: object | undefined) =>
		Object.keys(items ?? {}).length > 0;
	const extensions = {
		...(has(config.operations?.tools)
			? { operations: [{ version: "3" as const }] }
			: {}),
		...(has(content?.disclosures)
			? { disclosures: [{ version: "1" as const }] }
			: {}),
		...(has(content?.links) ? { links: [{ version: "1" as const }] } : {}),
	};
	return has(extensions) ? { extensions } : {};
}

const personalAgentDiscovery = service.personalAgentDiscovery.handler(
	async ({ input, context }) => {
		const organization = await readTenant("personal_agent_discovery", () =>
			getOrganizationById(context.db, input.organizationId),
		);
		if (
			!organization?.features?.os ||
			isOrganizationOffboarding(organization.metadata)
		)
			return null;
		const config = PersonalAgentDiscoveryConfigSchema.safeParse(
			organization.metadata?.personalAgentProtocol,
		);
		if (
			!config.success ||
			config.data.domain.toLowerCase() !== input.hostname.toLowerCase()
		)
			return null;
		const issuer = poppyIssuerUrl(context.env.API_URL, organization.id);
		return {
			protocol_version: "1.0" as const,
			organization: { name: organization.name, domain: config.data.domain },
			auth:
				issuer && config.data.directSignIn
					? { issuer, ...poppyDirectSignInScopes(config.data) }
					: {
							disabled: true as const,
							...(issuer
								? { issuer, ...poppyResourceScopes(config.data) }
								: {}),
						},
			...(config.data.companyAgent
				? {
						agent: {
							protocols: [
								{
									type: "poppy" as const,
									endpoint: `${config.data.mcpUrl.replace(/\/$/, "")}/poppy/conversations`,
									description: config.data.companyAgent.description,
								},
							],
						},
					}
				: {}),
			...(config.data.interfaces
				? {
						tasks: {
							endpoint: `${config.data.mcpUrl.replace(/\/$/, "")}/poppy/tasks`,
						},
					}
				: {}),
			...poppyExtensions(config.data),
			apis: [
				{
					type: "mcp" as const,
					url: config.data.mcpUrl,
					description: config.data.description,
				},
			],
		};
	},
);

export const osTenantContractRouter = osTenantOs.router({
	personalAgentConversation: service.personalAgentConversation.handler(
		({ input, context }) =>
			personalAgentConversation(context.db, context.env, input),
	),
	personalAgentInterfaces: service.personalAgentInterfaces.handler(
		({ input, context }) =>
			personalAgentInterfaces(context.db, context.env, input),
	),
	personalAgentOperation: service.personalAgentOperation.handler(
		({ input, context }) =>
			personalAgentOperation(context.db, context.env, input),
	),
	personalAgentOperationSettle: service.personalAgentOperationSettle.handler(
		({ input, context }) =>
			settlePersonalAgentOperationAttempt(context.db, input),
	),
	personalAgentSession: service.personalAgentSession.handler(
		({ input, context }) =>
			verifySignedOutPersonalAgentSession(context.db, input, context.env),
	),
	personalAgentResource: service.personalAgentResource.handler(
		({ input, context }) =>
			personalAgentResource(context.db, context.env, input),
	),
	personalAgentDiscovery,
	resolve,
	resolveHostname,
});
