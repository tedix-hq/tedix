import type { OrganizationAccountAccessRow } from "@tedix/api-contract/schemas/connection-account-access";
import {
	ConnectionConsumerGrantsSchema,
	type ConnectionConsumerGrants,
} from "@tedix/api-contract/schemas/connection-credentials";
import { connectionAccountAuditKey } from "@tedix/api-contract/utils/connection-account-audit";
import {
	listMemberAccountSlots,
	listOrganizationAccountAccessFacts,
} from "@tedix/db/queries/connection-account-access";
import { getConnectionInstance } from "@tedix/db/queries/connection-instances";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { getConnectionConsumerGrants } from "@tedix/db/queries/organizations/provider-settings";
import { readPersonalConnectionConsumerPolicy } from "@tedix/db/queries/personal-connection-grants";
import { listPersonalResourceDelegations } from "@tedix/db/queries/personal-resource-delegations";
import { getDescopeManagement } from "../../../lib/descope-management";
import { requireOrgId } from "../../org-scope";
import { withAuthorization } from "../../orpc-authorization";
import { readConnectionProviders } from "./provider-read";
import { summarizeCredential } from "./credential-summary";
import { authedOs } from "./policy-resolution";
import { collectReferencedProviders } from "./provider-references";

type Account = {
	providerId: string;
	connectionInstanceId?: string;
	ownerUserId?: string;
	subject?: string;
	label: string | null;
};

function grantEntries(value: unknown): [string, unknown][] {
	const grants = typeof value === "string" ? JSON.parse(value) : value;
	return grants && typeof grants === "object" ? Object.entries(grants) : [];
}

type ResourceConsent = OrganizationAccountAccessRow["resourceConsents"][number];
const noStandingGrant = {
	mode: "selected",
	tediIds: [],
	skills: [],
} satisfies ConnectionConsumerGrants;

function permitsResourceConsent(
	policy: ConnectionConsumerGrants | null,
	consent: ResourceConsent,
) {
	return (
		!policy ||
		policy.mode === "all" ||
		policy.tediIds.includes(consent.tediId) ||
		policy.skills.some(
			({ id, revision }) =>
				id === consent.skillId && revision === consent.skillRevision,
		)
	);
}

export const listOrganizationAccountAccess =
	authedOs.listOrganizationAccountAccess
		.use(withAuthorization("integrations:manage", "connections.admin"))
		.handler(async ({ context, input }) => {
			const organizationId = requireOrgId(context);
			const [facts, catalog, organization, references] = await Promise.all([
				listOrganizationAccountAccessFacts(context.db, organizationId),
				readConnectionProviders(context),
				getOrganizationById(context.db, organizationId),
				collectReferencedProviders(context.db, organizationId),
			]);
			const providers = new Map(
				catalog.data.map((provider) => [provider.appId, provider]),
			);
			const owners = new Map(
				facts.owners.map((owner) => [owner.subject, owner]),
			);
			const usage = new Map(
				facts.usage.map(({ resourceId, lastUsedAt }) => [
					resourceId,
					lastUsedAt?.toISOString() ?? null,
				]),
			);
			const candidates = new Map<string, Account>();
			const remember = (account: Account) => {
				const key = connectionAccountAuditKey({
					...account,
					ownerUserId: account.subject,
				});
				if (!candidates.has(key)) candidates.set(key, account);
			};
			const tenantId = organization?.descopeTenantId;
			for (const provider of providers.values()) {
				if (tenantId && provider.supportedScopes.includes("tenant"))
					remember({ providerId: provider.appId, label: null });
			}
			for (const instance of facts.instances) {
				if (instance.tokenIds.length > 0)
					remember({
						providerId: instance.providerId,
						connectionInstanceId: instance.id,
						label: instance.label,
					});
			}
			const personalReferences = references.personalAccountReferences;
			const pinnedAccounts = [...personalReferences.values()].flatMap((ids) =>
				[...ids].filter((id): id is string => id !== null),
			);
			for (const account of await listMemberAccountSlots(
				context.db,
				organizationId,
				pinnedAccounts,
			)) {
				const owner = owners.get(account.subject);
				if (
					owner &&
					account.tokenIds.length > 0 &&
					personalReferences.get(account.providerId)?.has(account.id)
				)
					remember({
						providerId: account.providerId,
						connectionInstanceId: account.id,
						label: account.label,
						ownerUserId: owner.userId,
						subject: owner.subject,
					});
			}
			const grantPrefix = `${encodeURIComponent(organizationId)}:`;
			for (const owner of facts.owners) {
				for (const [providerId, pins] of personalReferences)
					if (pins.has(null))
						remember({
							providerId,
							label: null,
							ownerUserId: owner.userId,
							subject: owner.subject,
						});
				for (const [key, value] of grantEntries(owner.consumerGrants)) {
					if (!key.startsWith(grantPrefix)) continue;
					const policy = ConnectionConsumerGrantsSchema.safeParse(value);
					if (
						!policy.success ||
						(policy.data.mode === "selected" &&
							policy.data.tediIds.length === 0 &&
							policy.data.skills.length === 0)
					)
						continue;
					const [, provider, instance] = key.split(":");
					if (!provider || instance === undefined) continue;
					remember({
						providerId: decodeURIComponent(provider),
						connectionInstanceId: decodeURIComponent(instance) || undefined,
						label: null,
						ownerUserId: owner.userId,
						subject: owner.subject,
					});
				}
			}
			const resourceConsents = new Map<string, ResourceConsent[]>();
			let verificationComplete = Boolean(tenantId) && references.complete;
			const now = new Date().toISOString();
			for (let start = 0; start < facts.owners.length; start += 6) {
				await Promise.all(
					facts.owners.slice(start, start + 6).map(async (owner) => {
						const grants = await listPersonalResourceDelegations(context.db, {
							organizationId,
							ownerUserId: owner.subject,
							limit: 100,
						});
						if (grants.length === 100) verificationComplete = false;
						for (const grant of grants) {
							if (grant.revokedAt || grant.expiresAt <= now) continue;
							const {
								providerId,
								connectionInstanceId,
								tediId,
								skillId,
								skillRevision,
								expiresAt,
							} = grant;
							const account = {
								providerId,
								connectionInstanceId,
								label: null,
								ownerUserId: owner.userId,
								subject: owner.subject,
							};
							remember(account);
							const key = connectionAccountAuditKey({
								...account,
								ownerUserId: owner.subject,
							});
							const consents = resourceConsents.get(key) ?? [];
							consents.push({ tediId, skillId, skillRevision, expiresAt });
							resourceConsents.set(key, consents);
						}
					}),
				);
			}
			for (const resource of usage.keys()) {
				if (!resource || candidates.has(resource)) continue;
				const [providerId, connectionInstanceId, subject] =
					JSON.parse(resource);
				const owner =
					typeof subject === "string" ? owners.get(subject) : undefined;
				if (!owner || typeof providerId !== "string") continue;
				remember({
					providerId,
					connectionInstanceId: connectionInstanceId ?? undefined,
					label: null,
					ownerUserId: owner.userId,
					subject: owner.subject,
				});
			}

			const accounts: OrganizationAccountAccessRow[] = [];
			const ordered = [...candidates.entries()].sort(([a], [b]) =>
				a.localeCompare(b),
			);
			const vault = getDescopeManagement(context.env, true);
			for (let start = 0; start < ordered.length; start += 6) {
				const rows = await Promise.all(
					ordered.slice(start, start + 6).map(async ([key, account]) => {
						const { providerId, connectionInstanceId, ownerUserId, subject } =
							account;
						const provider = providers.get(providerId);
						if (!provider) return null;
						let { label } = account;
						if (connectionInstanceId && subject && label === null) {
							const instance = await getConnectionInstance(
								context.db,
								{ userId: subject },
								connectionInstanceId,
								providerId,
							);
							if (!instance?.tokenSub || !instance.tokenIds.length) return null;
							label = instance.label;
						}
						if (!connectionInstanceId) {
							const outbound = vault.management.outboundApplication;
							try {
								const credential = subject
									? await outbound.fetchToken(providerId, subject, undefined, {
											forceRefresh: false,
										})
									: await outbound.fetchTenantToken(providerId, tenantId!, {
											forceRefresh: false,
										});
								const { state } = summarizeCredential(
									credential,
									Date.now(),
									Boolean(subject),
								);
								if (state === "restricted" || state === "unknown")
									verificationComplete = false;
								if (state !== "present") return null;
							} catch {
								verificationComplete = false;
								return null;
							}
						}
						const policy = (instanceId?: string) =>
							ownerUserId
								? readPersonalConnectionConsumerPolicy(
										context.db,
										ownerUserId,
										organizationId,
										providerId,
										instanceId,
									)
								: getConnectionConsumerGrants(
										context.db,
										organizationId,
										providerId,
										instanceId,
									);
						const [providerPolicy, accountPolicy] = await Promise.all([
							policy(),
							connectionInstanceId ? policy(connectionInstanceId) : null,
						]);
						return {
							providerId,
							providerName: provider.name,
							accountId: connectionInstanceId ?? null,
							label,
							credentialEvidence: connectionInstanceId
								? ("recorded_grant" as const)
								: ("vault_present" as const),
							ownerClass: subject
								? ("personal" as const)
								: ("organization" as const),
							ownerUserId: ownerUserId ?? null,
							providerGrants: providerPolicy ?? noStandingGrant,
							accountGrants: connectionInstanceId
								? (accountPolicy ?? noStandingGrant)
								: null,
							resourceConsents: (resourceConsents.get(key) ?? []).filter(
								(consent) =>
									permitsResourceConsent(providerPolicy, consent) &&
									permitsResourceConsent(accountPolicy, consent),
							),
							lastUsedAt: usage.get(key) ?? null,
						};
					}),
				);
				for (const row of rows) if (row) accounts.push(row);
				if (accounts.length > input.offset + input.limit) break;
			}
			return {
				organizationId,
				accounts: accounts.slice(input.offset, input.offset + input.limit),
				hasMore: accounts.length > input.offset + input.limit,
				verificationComplete,
			};
		});
