import { Trash } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type * as z from "zod";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Alert, LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Empty, EmptyHeader, EmptyTitle } from "@/components/kumo/empty";
import { Collection, SettingsSection } from "@/components/kumo/page";
import { ResponsiveFormSurface } from "@/components/kumo/responsive-form-surface";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { ListSkeleton } from "@/components/list-skeleton";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQueryKeys } from "@/lib/os-query-options";
import {
	tediRosterQueryOptions,
	tediSecretsQueryOptions,
} from "@/lib/query-options/tedis";
import {
	TEDI_SECRETS_MANAGE_DENIED_REASON,
	TEDI_SECRETS_UNKNOWN_REASON,
} from "@/lib/tedi-permissions";
import { SettingsRecordRow } from "./settings-record-row";
import {
	CopySecretForm,
	SecretSettingsForm,
} from "./tedi-secret-settings-forms";
import { useTediSettingsRemoval } from "./tedi-settings-removal";
import { didSave } from "./tedi-settings-update";
import type { secretSettingsSchema } from "./tedi-settings-validation";

export function TediCredentialSettings({
	tediId,
	canReadSecrets,
	canManageSecrets,
}: {
	tediId: string;
	canReadSecrets: boolean;
	canManageSecrets: boolean;
}) {
	const queryClient = useQueryClient();
	const [secretFormOpen, setSecretFormOpen] = useState(false);
	const [copyFormOpen, setCopyFormOpen] = useState(false);
	const [copySourceId, setCopySourceId] = useState("");
	const secrets = useQuery({
		...tediSecretsQueryOptions(tediId),
		enabled: canReadSecrets,
	});
	const roster = useQuery({
		...tediRosterQueryOptions(100),
		enabled: canManageSecrets,
	});
	const sourceSecrets = useQuery({
		...tediSecretsQueryOptions(copySourceId),
		enabled: canManageSecrets && copySourceId !== "",
	});
	const invalidateCredentials = () =>
		Promise.all([
			queryClient.invalidateQueries({ queryKey: osQueryKeys.tediSecrets() }),
			queryClient.invalidateQueries({ queryKey: osQueryKeys.tedis() }),
		]);

	const setSecret = useMutation({
		mutationFn: (value: z.output<typeof secretSettingsSchema>) =>
			osApi.tediSecrets.set({
				tediId,
				name: value.name,
				value: value.value,
			}),
		onSuccess: async () => {
			await invalidateCredentials();
			toast.success("Secret saved");
		},
		onError: (error) =>
			toast.error(errorMessage(error, "Failed to save secret")),
	});
	const copySecret = useMutation({
		mutationFn: (value: { sourceTediId: string; name: string }) =>
			osApi.tediSecrets.copy({ tediId, ...value }),
		onSuccess: async () => {
			await invalidateCredentials();
			toast.success("Secret copied");
		},
		onError: (error) =>
			toast.error(errorMessage(error, "Failed to copy secret")),
	});
	const deleteSecret = useMutation({
		mutationFn: (secretId: string) =>
			osApi.tediSecrets.delete({ tediId, secretId }),
		onMutate: async (secretId) => {
			const key = tediSecretsQueryOptions(tediId).queryKey;
			await queryClient.cancelQueries({ queryKey: key });
			const previous = queryClient.getQueryData(key);
			queryClient.setQueryData(key, (current: typeof secrets.data) =>
				current
					? {
							...current,
							data: current.data.filter((row) => row.id !== secretId),
						}
					: current,
			);
			return { previous, key };
		},
		onError: (error, _secretId, context) => {
			if (context?.previous)
				queryClient.setQueryData(context.key, context.previous);
			toast.error(errorMessage(error, "Failed to delete secret"));
		},
		onSettled: invalidateCredentials,
	});
	const { target, askRemoval, dialogProps } =
		useTediSettingsRemoval(deleteSecret);

	return (
		<SettingsSection heading="Encrypted credentials">
			{!canReadSecrets ? (
				<Alert>{TEDI_SECRETS_UNKNOWN_REASON}</Alert>
			) : !canManageSecrets ? (
				<Alert>{TEDI_SECRETS_MANAGE_DENIED_REASON}</Alert>
			) : null}
			<ResponsiveFormSurface
				title="Add credential"
				description="Store an encrypted secret for this tedi."
				mobileOpen={secretFormOpen}
				onMobileOpenChange={setSecretFormOpen}
			>
				<SecretSettingsForm
					disabled={!canManageSecrets || setSecret.isPending}
					onSave={(value) => didSave(setSecret.mutateAsync(value))}
				/>
			</ResponsiveFormSurface>
			{canManageSecrets ? (
				<ResponsiveFormSurface
					title="Copy from another tedi"
					description="Copy an encrypted secret from another tedi. The value is never shown."
					mobileOpen={copyFormOpen}
					onMobileOpenChange={setCopyFormOpen}
				>
					<CopySecretForm
						tedis={(roster.data?.data ?? []).filter((t) => t.id !== tediId)}
						sourceTediId={copySourceId}
						sourceSecretNames={(sourceSecrets.data?.data ?? []).map(
							(row) => row.name,
						)}
						disabled={copySecret.isPending}
						onSourceChange={setCopySourceId}
						onCopy={(value) => didSave(copySecret.mutateAsync(value))}
					/>
				</ResponsiveFormSurface>
			) : null}
			{!canReadSecrets ? null : secrets.isPending ? (
				<ListSkeleton rows={2} />
			) : secrets.isError ? (
				<LoadError
					title="Couldn't load encrypted credentials"
					error={secrets.error}
					onRetry={() => secrets.refetch()}
					retrying={secrets.isFetching}
				/>
			) : secrets.data.data.length === 0 ? (
				<Empty appearance="quiet" aria-live="polite">
					<EmptyHeader>
						<EmptyTitle>No credentials yet</EmptyTitle>
					</EmptyHeader>
				</Empty>
			) : (
				<Collection aria-label="Encrypted credentials">
					{secrets.data.data.map((secret) => (
						<SettingsRecordRow
							key={secret.id}
							title={
								<Text as="p" role="body" tone="mono">
									{secret.name}
								</Text>
							}
							description={secret.hint}
							trailing={
								<Button
									variant="ghost"
									size="icon-sm"
									aria-label={`Delete ${secret.name}`}
									disabled={!canManageSecrets || deleteSecret.isPending}
									onClick={() =>
										askRemoval({ id: secret.id, name: secret.name })
									}
									icon={<Trash className="size-4" />}
								/>
							}
						/>
					))}
				</Collection>
			)}
			<ConfirmDialog
				{...dialogProps}
				title={`Delete credential ${target?.name ?? ""}?`}
				description="The encrypted value is deleted permanently. This tedi can no longer use it."
				confirmLabel="Delete credential"
				pendingLabel="Deleting…"
			/>
		</SettingsSection>
	);
}
