import { useQuery } from "@tanstack/react-query";
import { browserMcpScopes } from "@tedix/auth/browser-mcp-scopes";
import type { Permission } from "@tedix/auth/rbac-definitions";
import { LoadError } from "@/components/kumo/alert";
import { Skeleton } from "@/components/kumo/skeleton";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { AccessKeyNames } from "@/components/team-role-permissions";
import { capabilityScopesQueryOptions } from "@/lib/query-options/admin";
import { isLocalSession } from "@/lib/local-inference";

/** The MCP capability scopes a member's role and selected overrides grant. */
export function MemberCapabilityScopes({
	organizationId,
	permissions,
}: {
	organizationId: string;
	permissions: readonly Permission[];
}) {
	const scopesQuery = useQuery(capabilityScopesQueryOptions(organizationId));
	const held = new Set<Permission>(permissions);
	const granted = new Set<string>(
		browserMcpScopes((permission) => held.has(permission)),
	);
	const scopes = (scopesQuery.data?.data ?? []).filter(
		(entry) =>
			granted.has(entry.scope) &&
			(!isLocalSession() || entry.scope !== "mcp:billing.read"),
	);

	return (
		<section aria-label="Access for connected apps and agents">
			<Text className="mb-2" role="label" tone="secondary">
				What this person can let a connected app or agent do. Each app or agent
				gets only the access this person approves for it.
			</Text>
			{scopesQuery.isPending ? (
				<Skeleton
					aria-label="Loading the access list"
					className="h-16"
					role="status"
				/>
			) : scopesQuery.isError ? (
				<LoadError
					title="The access list could not be loaded."
					error={scopesQuery.error}
					retryLabel="Try again"
					onRetry={() => scopesQuery.refetch()}
					retrying={scopesQuery.isFetching}
				/>
			) : scopes.length === 0 ? (
				<Text role="body" tone="secondary">
					These permissions give connected apps and agents no access.
				</Text>
			) : (
				<Surface className="p-3">
					<ul className="grid grid-cols-1 gap-3 sm:grid-cols-2">
						{scopes.map((entry) => (
							<li key={entry.scope}>
								<Text as="span" weight="medium">
									{entry.label}
								</Text>
								<Text role="label" tone="secondary">
									{entry.description}
								</Text>
							</li>
						))}
					</ul>
					<AccessKeyNames
						entries={scopes.map(({ scope, label }) => ({ name: scope, label }))}
					/>
				</Surface>
			)}
		</section>
	);
}
