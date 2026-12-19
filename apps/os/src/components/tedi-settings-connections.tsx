/** Tedi settings › Connections: shows provider status and lets an admin manage API keys for one tedi. */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { ConnectionProvider } from "@tedix/api-contract/schemas/connections";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Alert, LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { LoadingArea } from "@/components/loading-area";
import { Collection, SettingsSection } from "@/components/kumo/page";
import { SensitiveInput } from "@/components/kumo/sensitive-input";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { connectionProvidersQueryOptions } from "@/lib/query-options/connections";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { SettingsRecordRow } from "./settings-record-row";

export function TediConnectionsSection({
	tediId,
	canManage,
}: {
	tediId: string;
	canManage: boolean;
}) {
	const queryClient = useQueryClient();
	const providers = useQuery(connectionProvidersQueryOptions());
	const connections = useQuery(
		osQuery.connections.getTediConnections.queryOptions({ input: { tediId } }),
	);
	const [openAppId, setOpenAppId] = useState<string | null>(null);
	const [fields, setFields] = useState<Record<string, string>>({});

	const save = useMutation({
		mutationFn: (input: {
			providerId: string;
			apiKey?: string;
			credentialFields?: Record<string, string>;
		}) => osApi.connections.storeTediApiKey({ tediId, ...input }),
		onSuccess: async () => {
			// Drop the typed key from state; it is never shown again.
			setFields({});
			setOpenAppId(null);
			await queryClient.invalidateQueries({
				queryKey: osQueryKeys.connections(),
			});
			toast.success("API key saved");
		},
		onError: (error) =>
			toast.error(errorMessage(error, "API key could not be saved")),
	});

	const [disconnectTarget, setDisconnectTarget] =
		useState<ConnectionProvider | null>(null);
	const disconnect = useMutation({
		mutationFn: (appId: string) =>
			osApi.connections.disconnectTediProvider({
				tediId,
				appId,
				confirmDestructive: true,
			}),
		onSuccess: async () => {
			setDisconnectTarget(null);
			await queryClient.invalidateQueries({
				queryKey: osQueryKeys.connections(),
			});
			toast.success("Provider disconnected");
		},
	});

	const failed = providers.isError || connections.isError;
	const loaded = providers.isSuccess && connections.isSuccess;
	const apiKeyProviders = (providers.data?.data ?? []).filter(
		(provider) => provider.connectionType === "api_key",
	);
	const statusByApp = new Map(
		(connections.data?.data ?? []).map((row) => [row.appId, row.status]),
	);

	const submit = (provider: ConnectionProvider) => {
		const inputFields = provider.credentialProfile?.inputFields ?? [];
		if (inputFields.length > 0) {
			save.mutate({
				providerId: provider.appId,
				credentialFields: Object.fromEntries(
					inputFields.map((f) => [f.name, fields[f.name] ?? ""]),
				),
			});
			return;
		}
		save.mutate({
			providerId: provider.appId,
			apiKey: (fields.apiKey ?? "").trim(),
		});
	};

	const ready = (provider: ConnectionProvider) => {
		const inputFields = provider.credentialProfile?.inputFields ?? [];
		if (inputFields.length === 0) return Boolean(fields.apiKey?.trim());
		return inputFields.every(
			(f) => f.required === false || Boolean(fields[f.name]?.trim()),
		);
	};

	return (
		<SettingsSection
			heading="Connections"
			description="Give this tedi its own API key for a provider. The key is stored encrypted and is never shown again."
		>
			{providers.isError ? (
				<LoadError
					error={providers.error}
					onRetry={() => void providers.refetch()}
					retrying={providers.isFetching}
				/>
			) : null}
			{connections.isError ? (
				<LoadError
					error={connections.error}
					onRetry={() => void connections.refetch()}
					retrying={connections.isFetching}
				/>
			) : null}
			{!canManage ? (
				<Alert>Adding an API key requires the Update tedis permission.</Alert>
			) : null}
			{failed ? null : !loaded ? (
				<LoadingArea label="Loading connections" />
			) : (
				<Collection aria-label="API key providers">
					{apiKeyProviders.map((provider) => {
						const status = statusByApp.get(provider.appId);
						const keyAction = status ? "Replace API key" : "Add API key";
						const open = openAppId === provider.appId;
						const inputFields = provider.credentialProfile?.inputFields ?? [];
						return (
							<SettingsRecordRow
								key={provider.appId}
								title={provider.name}
								description={
									open ? (
										<form
											className="space-y-2 pt-2"
											onSubmit={(event) => {
												event.preventDefault();
												if (ready(provider) && !save.isPending)
													submit(provider);
											}}
										>
											{(inputFields.length > 0
												? inputFields
												: [
														{
															name: "apiKey",
															label: "API key",
															type: "password" as const,
															placeholder: "Enter your API key...",
														},
													]
											).map((f) => (
												<div key={f.name} className="space-y-1">
													<Text as="p" role="body" tone="secondary">
														{f.label}
													</Text>
													<SensitiveInput
														aria-label={`${provider.name} ${f.label}`}
														placeholder={f.placeholder}
														value={fields[f.name] ?? ""}
														onValueChange={(value: string) =>
															setFields((prev) => ({
																...prev,
																[f.name]: value,
															}))
														}
														autoComplete="off"
													/>
												</div>
											))}
											<div className="flex gap-2">
												<Button
													type="submit"
													loading={save.isPending}
													disabled={!ready(provider) || save.isPending}
												>
													Save key
												</Button>
												<Button
													type="button"
													variant="ghost"
													disabled={save.isPending}
													onClick={() => {
														setFields({});
														setOpenAppId(null);
													}}
												>
													Cancel
												</Button>
											</div>
										</form>
									) : (
										(provider.description ?? undefined)
									)
								}
								trailing={
									<div className="flex items-center gap-2">
										{status === "connected" ? (
											<Badge variant="success">Connected</Badge>
										) : status ? (
											<Badge variant="warning">Reconnect needed</Badge>
										) : (
											<Badge variant="neutral">Not connected</Badge>
										)}
										{status && canManage && !open ? (
											<Button
												variant="secondary"
												size="sm"
												onClick={() => setDisconnectTarget(provider)}
											>
												Disconnect
											</Button>
										) : null}
										{!open ? (
											<Button
												variant="secondary"
												size="sm"
												aria-label={`${keyAction} for ${provider.name}`}
												disabled={!canManage}
												onClick={() => {
													setFields({});
													setOpenAppId(provider.appId);
												}}
											>
												{keyAction}
											</Button>
										) : null}
									</div>
								}
							/>
						);
					})}
				</Collection>
			)}
			<ConfirmDialog
				open={disconnectTarget !== null}
				onOpenChange={(next) => {
					if (!next) setDisconnectTarget(null);
				}}
				title={`Disconnect ${disconnectTarget?.name ?? "provider"}?`}
				description="The stored tokens or API keys for this tedi are deleted. Reconnect to use the provider again."
				confirmLabel="Disconnect"
				pendingLabel="Disconnecting…"
				destructive
				isPending={disconnect.isPending}
				error={disconnect.error}
				onConfirm={() =>
					disconnectTarget && disconnect.mutate(disconnectTarget.appId)
				}
			/>
			{loaded && apiKeyProviders.length === 0 ? (
				<Text as="p" role="body" tone="secondary">
					No providers that accept an API key are set up for this organization.
				</Text>
			) : null}
		</SettingsSection>
	);
}
