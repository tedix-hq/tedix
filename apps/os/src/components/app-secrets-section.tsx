import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Key, Trash } from "@phosphor-icons/react";
import { toast } from "@/components/kumo/toast";
import { SecretAdapterUsage } from "@/components/app-adapter-secret-usage";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
	AlertDialogTrigger,
} from "@/components/kumo/alert-dialog";
import {
	AppTabTable,
	AppTabLoading,
	AppTabEmpty,
	AppTabError,
	AppTabDate,
} from "./app-detail-tab-shared";
import { TableCell, TableHead, TableRow } from "@/components/kumo/table";
import { Button } from "@/components/kumo/button";
import { SettingsSection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import {
	SECRETS_MANAGE_DENIED_REASON,
	useCanManageSecrets,
} from "@/lib/app-permissions";
import { appSecretsListQueryOptions } from "@/lib/query-options/apps";
import { osQueryKeys } from "@/lib/os-query-options";
import { errorMessage } from "@/lib/orpc-error";
import { StaleReadNotice } from "./mcp-config-section";

// =============================================================================
// SECRETS SECTION
// =============================================================================

export function SecretsSection({
	appId,
	readOnly = false,
}: {
	appId: string;
	readOnly?: boolean;
}) {
	const hasManagePermission = useCanManageSecrets();
	const canManageSecrets = !readOnly && hasManagePermission;
	const secrets = useQuery({
		...appSecretsListQueryOptions(appId),
		enabled: appId.length > 0,
		staleTime: 30_000,
	});
	const secretRows = secrets.data?.data ?? [];
	const secretsStale = secrets.isError && secrets.data != null;

	return (
		<SettingsSection heading="Secrets">
			{secrets.isPending && <AppTabLoading label="Loading secrets" />}
			{secrets.isError && !secrets.data && (
				<AppTabError title="Secrets are unavailable" query={secrets}>
					{errorMessage(secrets.error, "The secrets could not be read.")}
				</AppTabError>
			)}
			{secretsStale && (
				<StaleReadNotice
					title="Secrets could not be refreshed"
					error={secrets.error}
					query={secrets}
					before={
						secretRows.length
							? "Showing the secrets last loaded"
							: "No secrets were configured as of"
					}
					after={
						secretRows.length
							? "— they may be out of date."
							: "— that is not confirmed now."
					}
				/>
			)}
			{secrets.data && !secretsStale && secretRows.length === 0 && (
				<AppTabEmpty
					icon={<Key size={20} />}
					title="No secrets configured"
					description="No secrets configured for this app."
				/>
			)}

			{secretRows.length > 0 && (
				<AppTabTable
					label="App secrets"
					headings={
						<>
							<TableHead>Secret</TableHead>
							<TableHead>Added</TableHead>
							<TableHead className="text-right">
								<span className="sr-only">Actions</span>
							</TableHead>
						</>
					}
				>
					{secretRows.map((secret) => (
						<SecretRow
							key={secret.id}
							secret={secret}
							appId={appId}
							canManage={canManageSecrets}
						/>
					))}
				</AppTabTable>
			)}
		</SettingsSection>
	);
}

function SecretRow({
	secret,
	appId,
	canManage,
}: {
	secret: {
		id: string;
		name: string;
		hint: string | null;
		createdAt: string;
	};
	appId: string;
	canManage: boolean;
}) {
	const queryClient = useQueryClient();
	const listKey = appSecretsListQueryOptions(appId).queryKey;

	const deleteMutation = useMutation({
		mutationFn: () => osApi.appSecrets.delete({ appId, secretId: secret.id }),
		onMutate: async () => {
			await queryClient.cancelQueries({ queryKey: osQueryKeys.appSecrets() });
			const previous = queryClient.getQueryData(listKey);
			queryClient.setQueryData(listKey, (old) =>
				old
					? { ...old, data: old.data.filter((row) => row.id !== secret.id) }
					: old,
			);
			return { previous };
		},
		onError: (error, _vars, context) => {
			if (context?.previous) {
				queryClient.setQueryData(listKey, context.previous);
			}
			toast.error(errorMessage(error, "The secret could not be deleted."));
		},
		onSettled: () => {
			queryClient.invalidateQueries({ queryKey: osQueryKeys.appSecrets() });
		},
		onSuccess: () => {
			toast.success("Secret deleted");
		},
	});

	return (
		<TableRow>
			<TableCell className="whitespace-normal break-all">
				<div className="min-w-0">
					<Text as="span" role="body" tone="mono">
						{secret.name}
					</Text>
					{secret.hint && (
						<Text as="span" role="label" tone="secondary" className="ml-2">
							({secret.hint})
						</Text>
					)}
					<SecretAdapterUsage appId={appId} secretId={secret.id} />
				</div>
			</TableCell>
			<TableCell>
				<AppTabDate value={secret.createdAt} />
			</TableCell>
			<TableCell className="text-right">
				<AlertDialog>
					<AlertDialogTrigger
						render={
							<Button
								variant="ghost"
								size="icon-sm"
								className="self-end text-kumo-danger hover:text-kumo-danger sm:self-auto"
								disabled={!canManage || deleteMutation.isPending}
								title={canManage ? undefined : SECRETS_MANAGE_DENIED_REASON}
								aria-label={`Delete secret ${secret.name}`}
								icon={<Trash size={14} />}
							/>
						}
					/>
					<AlertDialogContent>
						<AlertDialogHeader>
							<AlertDialogTitle>Delete {secret.name}?</AlertDialogTitle>
							<AlertDialogDescription>
								Requests that depend on this secret may stop working. This
								action cannot be undone.
							</AlertDialogDescription>
						</AlertDialogHeader>
						<AlertDialogFooter>
							<AlertDialogCancel>Cancel</AlertDialogCancel>
							<AlertDialogAction
								variant="destructive"
								disabled={deleteMutation.isPending}
								onClick={() => deleteMutation.mutate()}
							>
								{deleteMutation.isPending ? "Deleting…" : "Delete secret"}
							</AlertDialogAction>
						</AlertDialogFooter>
					</AlertDialogContent>
				</AlertDialog>
			</TableCell>
		</TableRow>
	);
}
