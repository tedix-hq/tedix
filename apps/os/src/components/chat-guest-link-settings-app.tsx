import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Alert, AlertDescription, LoadError } from "@/components/kumo/alert";
import { SettingsSection } from "@/components/kumo/page";
import { SettingsRow, SettingsRows } from "@/components/kumo/settings-row";
import { Skeleton } from "@/components/kumo/skeleton";
import { Switch } from "@/components/kumo/switch";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";

/** The owner's switch for guest links to chats. On unless turned off. */
export function ChatGuestLinkSettingsApp({
	organizationId,
}: {
	organizationId: string;
}) {
	const cache = useQueryClient();
	const organization = useQuery(
		osQuery.organizations.get.queryOptions({ input: { organizationId } }),
	);
	const save = useMutation({
		mutationFn: (enabled: boolean) =>
			osApi.organizations.update({
				organizationId,
				metadata: { chatGuestLinks: enabled },
			}),
		onSettled: () =>
			cache.invalidateQueries({ queryKey: osQuery.organizations.key() }),
	});
	return (
		<SettingsSection
			aria-label="Guest links"
			heading="Guest links"
			description="Let people share one chat with someone without an account. Turning this off also stops links already shared."
		>
			{organization.isPending ? (
				<div aria-busy="true" aria-label="Loading guest links">
					<Skeleton className="h-6 w-64" />
				</div>
			) : organization.isError ? (
				<LoadError
					title="The guest link setting could not be loaded"
					error={organization.error}
					onRetry={() => void organization.refetch()}
					retrying={organization.isFetching}
				/>
			) : (
				<SettingsRows>
					<SettingsRow title="Allow guest links to chats">
						<Switch
							aria-label="Allow guest links to chats"
							checked={
								save.isPending
									? save.variables
									: organization.data.metadata?.chatGuestLinks !== false
							}
							onCheckedChange={(enabled) => save.mutate(enabled)}
							disabled={save.isPending}
						/>
					</SettingsRow>
				</SettingsRows>
			)}
			{save.isError && (
				<Alert variant="destructive">
					<AlertDescription>
						The setting could not be saved:{" "}
						{errorMessage(save.error, "Try again.")}
					</AlertDescription>
				</Alert>
			)}
		</SettingsSection>
	);
}
