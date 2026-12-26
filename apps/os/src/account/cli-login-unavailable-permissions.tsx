import { useQuery } from "@tanstack/react-query";
import { cliLoginSelectedPermissions } from "@/account/cli-login-permissions";
import { offeredConnectionScopesQueryOptions } from "@/account/query-options";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Text } from "@/components/kumo/text";

/**
 * Names, for each selected organization, the chosen connected-app permissions
 * its sign-in goes on without. Says nothing for one that offers them all.
 */
export function CliLoginUnavailablePermissions({
	organizations,
	scopes,
}: {
	organizations: readonly { organizationId: string; name: string }[];
	scopes: readonly string[];
}) {
	const chosen = cliLoginSelectedPermissions(scopes).filter(({ name }) =>
		name.startsWith("connections."),
	);
	const offers = useQuery({
		...offeredConnectionScopesQueryOptions(
			organizations.map(({ organizationId }) => organizationId).sort(),
		),
		enabled: chosen.length > 0 && organizations.length > 0,
	});
	if (chosen.length === 0 || organizations.length === 0) return null;
	if (offers.isPending)
		return (
			<Text role="label" tone="secondary">
				Checking which connected-app permissions are available…
			</Text>
		);

	const offered = new Map(
		offers.data?.data.map((row) => [row.organizationId, row.offered]),
	);
	const unchecked = organizations.filter(
		({ organizationId }) => !offered.get(organizationId),
	);
	return (
		<>
			{organizations.map(({ organizationId, name }) => {
				const list = offered.get(organizationId);
				const missing = list
					? chosen.filter((permission) => !list.includes(permission.name))
					: [];
				if (missing.length === 0) return null;
				return (
					<Alert key={organizationId}>
						<AlertTitle>Not available for {name}</AlertTitle>
						<AlertDescription>
							<ul className="list-disc pl-4">
								{missing.map((permission) => (
									<li key={permission.name}>{permission.description}</li>
								))}
							</ul>
							{missing.length === scopes.length
								? "You chose nothing else, so this sign-in would fail. Choose other permissions."
								: `The sign-in to ${name} continues without ${missing.length === 1 ? "it" : "them"}.`}
						</AlertDescription>
					</Alert>
				);
			})}
			{unchecked.length > 0 ? (
				<Text role="label" tone="secondary">
					Couldn’t check the connected-app permissions for{" "}
					{unchecked.map(({ name }) => name).join(", ")}. If one isn’t
					available, the sign-in continues without it and names it.
				</Text>
			) : null}
		</>
	);
}
