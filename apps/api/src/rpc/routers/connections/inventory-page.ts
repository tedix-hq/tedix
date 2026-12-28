import type {
	ConnectionInventory,
	ConnectionInventoryInput,
	ConnectionInventoryRow,
} from "@tedix/api-contract/schemas/connection-inventory";
import { projectConnectionCapabilities } from "@tedix/api-contract/utils/connection-capabilities";
import { listUpstreamHealthByApp } from "@tedix/db/queries/mcp-upstream-health";
import type { BaseContext } from "../../orpc";
import {
	isInventoryVerified,
	type InventoryAccount,
} from "./inventory-accounts";
import {
	addPersonalOrganizationUsage,
	personalAccountUsage,
} from "./personal-account-usage";
import type { ReferencedProviders } from "./provider-credential-profiles";

export async function assembleInventoryPage(
	context: BaseContext,
	input: ConnectionInventoryInput,
	{
		organizationId,
		accounts,
		references,
		ownedInstances,
		instancesTruncated,
	}: {
		organizationId: string;
		accounts: readonly InventoryAccount[];
		references: ReferencedProviders;
		ownedInstances: ReadonlySet<string>;
		instancesTruncated: boolean;
	},
): Promise<ConnectionInventory> {
	const myAccounts = input.scope === "my_accounts";
	const verificationComplete =
		!instancesTruncated && isInventoryVerified(accounts);
	const filtered = accounts
		.map((row) => ({
			...row,
			...(row.scope === "user"
				? {
						personalUsage: personalAccountUsage(
							row,
							references,
							ownedInstances,
						),
					}
				: {}),
			capabilities: projectConnectionCapabilities(row),
			toolCapabilities:
				references.toolCapabilities.get(row.provider.appId) ?? [],
			toolCapabilitiesComplete:
				references.complete &&
				(references.toolCapabilitiesComplete.get(row.provider.appId) ?? true),
		}))
		.filter(
			(row) =>
				(input.connectionInstanceId === undefined ||
					(row.connectionInstanceId ?? null) === input.connectionInstanceId) &&
				(!myAccounts ||
					Boolean(
						row.connectionInstanceId ||
						row.connection ||
						row.hasStoredGrant ||
						row.recordedState ||
						row.refusedAt,
					)) &&
				`${row.provider.name} ${row.instanceLabel ?? ""}`
					.toLowerCase()
					.includes(input.q.toLowerCase()) &&
				(input.status === "all" ||
					(input.status === "attention" &&
						(row.accountState === "missing" ||
							row.accountState === "expired" ||
							row.recordedState !== undefined ||
							row.refusedAt !== undefined)) ||
					(input.status === "unchecked" &&
						(row.accountState === "restricted" ||
							row.accountState === "unknown")) ||
					(input.status === "in_use" &&
						(row.personalUsage
							? row.personalUsage === "referenced"
							: row.references.length > 0)) ||
					(input.status === "unused" &&
						(row.personalUsage
							? row.personalUsage === "not_used_here"
							: row.referencesComplete && row.references.length === 0))),
		)
		.sort((a, b) => a.provider.name.localeCompare(b.provider.name));
	const rawPage = filtered.slice(input.offset, input.offset + input.limit);
	const upstreamHealth = await listUpstreamHealthByApp(
		context.db,
		organizationId,
		[
			...new Set(
				rawPage.flatMap((row) =>
					[...row.references, ...(row.bindingTargets ?? [])].map(
						(reference) => reference.appId,
					),
				),
			),
		],
	);
	const describeUse = (
		reference: ConnectionInventoryRow["references"][number],
		providerId: string,
	) => {
		// A gateway app answers for many providers, so its last error is not
		// evidence about this one.
		const health =
			reference.source === "aggregate"
				? undefined
				: upstreamHealth.get(reference.appId);
		const scopes = references.accountScopes
			.get(providerId)
			?.get(reference.appId);
		return {
			...reference,
			...(scopes && { accountScopes: [...scopes] }),
			...(health && { upstreamHealth: health }),
		};
	};
	const page = rawPage.map((row) => ({
		...row,
		references: row.references.map((reference) =>
			describeUse(reference, row.provider.appId),
		),
		...(row.bindingTargets
			? {
					bindingTargets: row.bindingTargets.map((reference) =>
						describeUse(reference, row.provider.appId),
					),
				}
			: {}),
	}));
	return {
		organizationId,
		scope: input.scope,
		observedAt: new Date().toISOString(),
		rows:
			myAccounts && page.length
				? await addPersonalOrganizationUsage(
						context,
						page,
						ownedInstances,
						organizationId,
						references,
					)
				: page,
		total: filtered.length,
		hasMore: input.offset + input.limit < filtered.length,
		verificationComplete,
		referencesComplete: references.complete,
		issues: [
			...(!verificationComplete
				? [
						{
							source: "credentials" as const,
							message:
								"Some accounts could not be verified. Missing rows do not prove that no account exists.",
						},
					]
				: []),
			...(!references.complete
				? [
						{
							source: "references" as const,
							message: "App references could not be completely verified.",
						},
					]
				: []),
		],
	};
}
