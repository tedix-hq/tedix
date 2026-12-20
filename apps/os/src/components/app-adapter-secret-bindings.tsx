/**
 * "Manage secrets" on one adapter row: bind an app or organization secret to
 * each secret slot of the adapter type, unbind it again, and see which
 * required slots are still empty.
 *
 * The slots come from `ADAPTER_TYPE_SPECS`, the same table the API validates
 * `adapterBindings.set` against, so the picker never offers a path the server
 * would refuse. Binding changes need an organization admin or owner on the
 * server (`apps:update` plus the role check); without `apps:update` the
 * controls render disabled with the reason. The missing-slot warning is the
 * server's `adapterBindings.validate` result, refreshed after every change.
 * Only secret names are shown, never values.
 */

import { useQuery } from "@tanstack/react-query";
import { ADAPTER_TYPE_SPECS } from "@tedix/api-contract/schemas/adapter-bindings";
import type { AdapterType } from "@tedix/api-contract/schemas/adapters";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/kumo/dialog";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { appSecretsListQueryOptions } from "@/lib/query-options/apps";
import { operationalContextQueryOptions } from "@/lib/query-options/admin";
import { osQuery } from "@/lib/os-query-options";
import {
	choiceValue,
	type SecretChoice,
	SlotRow,
	ValidationSummary,
} from "./app-adapter-secret-binding-slots";

interface AdapterSecretProps {
	appId: string;
	adapterId: string;
	adapterType: string;
	adapterLabel: string;
	canManage: boolean;
}

export function AdapterSecretsDialog(props: AdapterSecretProps) {
	const { adapterLabel, canManage } = props;
	return (
		<Dialog>
			<DialogTrigger
				render={
					<Button
						variant="outline"
						size="sm"
						aria-label={`Manage secrets for ${adapterLabel}`}
					/>
				}
			>
				Manage secrets
			</DialogTrigger>
			<DialogContent size="lg">
				<DialogHeader>
					<DialogTitle>Secrets for {adapterLabel}</DialogTitle>
					<DialogDescription>
						Pick the app or organization secret each setting reads. Secret
						values are never shown here.
					</DialogDescription>
				</DialogHeader>
				<AdapterSecretsPanel {...props} canManage={canManage} />
			</DialogContent>
		</Dialog>
	);
}

function AdapterSecretsPanel({
	appId,
	adapterId,
	adapterType,
	canManage,
}: AdapterSecretProps) {
	const spec = ADAPTER_TYPE_SPECS[adapterType as AdapterType] as
		| (typeof ADAPTER_TYPE_SPECS)[AdapterType]
		| undefined;
	const slots = spec?.bindings ?? [];
	const organizationId = useQuery(operationalContextQueryOptions()).data
		?.organization?.id;
	const bindings = useQuery(
		osQuery.adapterBindings.listByAdapter.queryOptions({
			input: { adapterId },
		}),
	);
	const validation = useQuery({
		...osQuery.adapterBindings.validate.queryOptions({ input: { adapterId } }),
		enabled: slots.length > 0,
	});
	const appSecrets = useQuery({
		...appSecretsListQueryOptions(appId),
		enabled: slots.length > 0,
	});
	const orgSecrets = useQuery({
		...osQuery.secrets.list.queryOptions({
			input: { organizationId: organizationId ?? "" },
		}),
		enabled: slots.length > 0 && Boolean(organizationId),
		retry: false,
	});

	if (slots.length === 0) {
		return (
			<Text as="p" role="label" tone="secondary" className="m-0">
				This adapter type takes no secrets.
			</Text>
		);
	}

	const choices: SecretChoice[] = [
		...(appSecrets.data?.data ?? []).map((secret) => ({
			value: choiceValue("app", secret.id),
			label: secret.name,
			scope: "app" as const,
			secretId: secret.id,
		})),
		...(orgSecrets.data?.data ?? []).map((secret) => ({
			value: choiceValue("organization", secret.id),
			label: `${secret.name} (organization)`,
			scope: "organization" as const,
			secretId: secret.id,
		})),
	];
	const bound = bindings.isSuccess
		? new Map(
				bindings.data.bindings.map((binding) => [binding.configPath, binding]),
			)
		: null;

	return (
		<div className="flex flex-col gap-4">
			<ValidationSummary
				pending={validation.isPending}
				error={validation.error}
				onRetry={() => validation.refetch()}
				retrying={validation.isFetching}
				missing={validation.data?.missing ?? []}
				problems={validation.data?.errors ?? []}
				slots={slots}
			/>
			{(appSecrets.isError || orgSecrets.isError) && (
				<LoadError
					title="Some secrets could not be listed"
					help="The picker may be incomplete."
					error={appSecrets.error ?? orgSecrets.error}
					onRetry={() => {
						if (appSecrets.isError) void appSecrets.refetch();
						if (orgSecrets.isError) void orgSecrets.refetch();
					}}
					retrying={appSecrets.isFetching || orgSecrets.isFetching}
				/>
			)}
			{bindings.isPending && <ListSkeleton rows={slots.length} />}
			{bindings.isError && (
				<LoadError
					title="Bound secrets could not be read"
					error={bindings.error}
					onRetry={() => bindings.refetch()}
					retrying={bindings.isFetching}
				/>
			)}
			{bound && (
				<ul
					aria-label="Secret slots"
					className="m-0 flex list-none flex-col gap-3 p-0"
				>
					{slots.map((slot) => (
						<SlotRow
							key={slot.configKey}
							slot={slot}
							appId={appId}
							adapterId={adapterId}
							choices={choices}
							boundBinding={bound.get(slot.configKey) ?? null}
							canManage={canManage}
						/>
					))}
				</ul>
			)}
		</div>
	);
}
