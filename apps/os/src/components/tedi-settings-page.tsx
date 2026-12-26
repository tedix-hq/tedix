import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Alert, LoadError } from "@/components/kumo/alert";
import { Grid } from "@/components/kumo/grid";
import {
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
	SettingsSection,
} from "@/components/kumo/page";
import { toast } from "@/components/kumo/toast";
import { ListSkeleton } from "@/components/list-skeleton";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { tediDetailQueryOptions } from "@/lib/query-options/tedis";
import {
	TEDIS_MANAGE_DENIED_REASON,
	useCanManageTediSecrets,
	useCanManageTedis,
	useCanReadTediSecrets,
} from "@/lib/tedi-permissions";
import { TediConsoleAccess } from "./tedi-console-access";
import { TediAppAssignmentSettings } from "./tedi-settings-app-assignments";
import { TediConnectionsSection } from "./tedi-settings-connections";
import { TediCredentialSettings } from "./tedi-settings-credentials";
import { TediDomainSettings } from "./tedi-settings-domains";
import { TediGovernanceSettings } from "./tedi-settings-governance";
import { LiveChannelsForm } from "./tedi-settings-live-channels-form";
import { TediModelSettings } from "./tedi-settings-model";
import {
	TediProfileSettings,
	TediRepositorySettings,
} from "./tedi-settings-profile";
import {
	TediLifecycleSettings,
	TediRuntimeActions,
} from "./tedi-settings-runtime";
import { didSave, type TediSettingsEditorProps } from "./tedi-settings-update";
import { useTediSettingsChannels } from "./use-tedi-settings-channels";

export function TediSettingsPage({ tediId }: { tediId: string }) {
	const queryClient = useQueryClient();
	const canManage = useCanManageTedis();
	const canReadSecrets = useCanReadTediSecrets();
	const canManageSecrets = useCanManageTediSecrets();
	const tedi = useQuery(tediDetailQueryOptions(tediId));
	const invalidateTedi = () =>
		Promise.all([
			queryClient.invalidateQueries({ queryKey: osQueryKeys.tedis() }),
			queryClient.invalidateQueries({ queryKey: osQueryKeys.tediSecrets() }),
			queryClient.invalidateQueries({
				queryKey: osQueryKeys.tediAppAssignments(),
			}),
		]);
	const { channelValues, saveChannels, testChannelToken } =
		useTediSettingsChannels(tediId, tedi, invalidateTedi);
	const update = useMutation({
		...osQuery.tedis.update.mutationOptions(),
		onSuccess: async () => {
			await Promise.all([
				invalidateTedi(),
				queryClient.invalidateQueries({ queryKey: osQueryKeys.modelCatalog() }),
			]);
			toast.success("Tedi settings saved");
		},
		onError: (error) =>
			toast.error(errorMessage(error, "Failed to save tedi settings")),
	});

	if (tedi.isPending)
		return (
			<div role="status" aria-label="Loading settings…">
				<ListSkeleton rows={3} />
			</div>
		);
	if (tedi.isError) {
		return (
			<LoadError
				error={tedi.error}
				onRetry={() => {
					void tedi.refetch();
				}}
				retrying={tedi.isFetching}
				title="Tedi settings are unavailable"
			/>
		);
	}

	const editor: TediSettingsEditorProps = {
		tedi: tedi.data,
		disabled: !canManage || update.isPending,
		onSave: (changes) => update.mutate({ ...changes, tediId }),
	};
	const runtimeActions = { tediId, canManage, invalidateTedi };

	return (
		<Grid gap="none" className="gap-tedix-section">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Settings</SectionTitle>
					<SectionDescription>
						Identity, models, connections, and access.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>

			{!canManage ? <Alert>{TEDIS_MANAGE_DENIED_REASON}</Alert> : null}

			<TediConsoleAccess tediId={tediId} />
			<TediProfileSettings {...editor} />
			<SettingsSection heading="AI model and controls">
				<TediModelSettings {...editor} tediId={tediId} />
				<TediRuntimeActions
					{...runtimeActions}
					runtimeStatus={tedi.data.runtimeStatus}
				/>
			</SettingsSection>
			<SettingsSection
				heading="Live channels"
				description="Save channel settings and credentials together. Any connection problems appear after saving."
			>
				<LiveChannelsForm
					values={channelValues}
					canManage={canManage}
					canReadSecrets={canReadSecrets}
					canManageSecrets={canManageSecrets}
					isSaving={saveChannels.isPending}
					isTesting={testChannelToken.isPending}
					onSave={(value) => didSave(saveChannels.mutateAsync(value))}
					onTest={(channel, token) =>
						testChannelToken.mutate({ channel, token })
					}
				/>
			</SettingsSection>
			<TediConnectionsSection tediId={tediId} canManage={canManage} />
			<TediCredentialSettings
				tediId={tediId}
				canReadSecrets={canReadSecrets}
				canManageSecrets={canManageSecrets}
			/>
			<TediAppAssignmentSettings tediId={tediId} canManage={canManage} />
			<TediRepositorySettings {...editor} />
			<TediGovernanceSettings {...editor} />
			<TediDomainSettings tediId={tediId} canManage={canManage} />
			<TediLifecycleSettings {...runtimeActions} />
		</Grid>
	);
}
