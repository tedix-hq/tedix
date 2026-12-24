import { useQuery } from "@tanstack/react-query";
import { browserMcpScopes } from "@tedix/auth/browser-mcp-scopes";
import type { Permission } from "@tedix/auth/rbac-definitions";
import { LoadError } from "@/components/kumo/alert";
import { Skeleton } from "@/components/kumo/skeleton";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { capabilityScopesQueryOptions } from "@/lib/query-options/admin";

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
	const scopes = (scopesQuery.data?.data ?? []).filter((entry) =>
		granted.has(entry.scope),
	);

	return (
		<section aria-label="Capability scopes">
			<Text className="mb-2" role="label" tone="secondary">
				The MCP scopes these permissions grant in Tedix OS. An app or agent this
				member connects gets only the scopes they approve for it.
			</Text>
			{scopesQuery.isPending ? (
				<Skeleton
					aria-label="Loading capability scopes"
					className="h-16"
					role="status"
				/>
			) : scopesQuery.isError ? (
				<LoadError
					title="Capability scopes could not be loaded."
					error={scopesQuery.error}
					onRetry={() => scopesQuery.refetch()}
					retrying={scopesQuery.isFetching}
				/>
			) : scopes.length === 0 ? (
				<Text role="body" tone="secondary">
					These permissions grant no capability scopes.
				</Text>
			) : (
				<Surface className="p-3">
					<ul className="grid grid-cols-1 gap-3 sm:grid-cols-2">
						{scopes.map((entry) => (
							<li key={entry.scope}>
								<div className="flex flex-wrap items-baseline gap-2">
									<Text as="span" weight="medium">
										{entry.label}
									</Text>
									<Text as="code" role="label" tone="secondary">
										{entry.scope}
									</Text>
								</div>
								<Text role="label" tone="secondary">
									{entry.description}
								</Text>
							</li>
						))}
					</ul>
				</Surface>
			)}
		</section>
	);
}
