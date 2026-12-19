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

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
	BindingSlot,
	SecretScope,
} from "@tedix/api-contract/schemas/adapter-binding-slots";
import { ADAPTER_TYPE_SPECS } from "@tedix/api-contract/schemas/adapter-bindings";
import type { AdapterType } from "@tedix/api-contract/schemas/adapters";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	LoadError,
} from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/kumo/dialog";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { ListSkeleton } from "@/components/list-skeleton";
import { osApi } from "@/lib/api";
import { APPS_MANAGE_DENIED_REASON } from "@/lib/app-permissions";
import { appSecretsListQueryOptions } from "@/lib/query-options/apps";
import { operationalContextQueryOptions } from "@/lib/query-options/admin";
import { osQuery } from "@/lib/os-query-options";

interface AdapterSecretProps {
	appId: string;
	adapterId: string;
	adapterType: string;
	adapterLabel: string;
	canManage: boolean;
}

interface SecretChoice {
	value: string;
	label: string;
	scope: SecretScope;
	secretId: string;
}

const choiceValue = (scope: SecretScope, secretId: string) =>
	`${scope}:${secretId}`;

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

function ValidationSummary({
	pending,
	error,
	onRetry,
	retrying,
	missing,
	problems,
	slots,
}: {
	pending: boolean;
	error: unknown;
	onRetry: () => unknown;
	retrying: boolean;
	missing: string[];
	problems: Array<{ configKey: string; message: string }>;
	slots: BindingSlot[];
}) {
	if (pending) {
		return (
			<Skeleton
				className="h-4 w-48"
				role="status"
				aria-label="Checking required secrets"
			/>
		);
	}
	if (error) {
		return (
			<LoadError
				title="Required secrets could not be checked"
				error={error}
				onRetry={onRetry}
				retrying={retrying}
			/>
		);
	}
	if (missing.length === 0 && problems.length === 0) {
		return (
			<Text as="p" role="label" tone="secondary" className="m-0">
				All required secrets are bound.
			</Text>
		);
	}
	const label = (configKey: string) =>
		slots.find((slot) => slot.configKey === configKey)?.label ?? configKey;
	return (
		<Alert variant="warning">
			<AlertTitle>Required secrets are missing</AlertTitle>
			<AlertDescription>
				<ul aria-label="Validation" className="m-0 list-none p-0">
					{missing.map((configKey) => (
						<li key={`missing-${configKey}`}>
							{label(configKey)} ({configKey}) has no secret bound.
						</li>
					))}
					{problems.map((problem) => (
						<li key={`error-${problem.configKey}`}>
							{label(problem.configKey)} ({problem.configKey}):{" "}
							{problem.message}
						</li>
					))}
				</ul>
			</AlertDescription>
		</Alert>
	);
}

type BoundBinding = NonNullable<
	Awaited<ReturnType<typeof osApi.adapterBindings.get>>
>;

function SlotRow({
	slot,
	appId,
	adapterId,
	choices,
	boundBinding,
	canManage,
}: {
	slot: BindingSlot;
	appId: string;
	adapterId: string;
	choices: SecretChoice[];
	boundBinding: BoundBinding | null;
	canManage: boolean;
}) {
	const queryClient = useQueryClient();
	const [picked, setPicked] = useState("");
	const current = boundBinding
		? choiceValue(boundBinding.secretScope, boundBinding.secretId)
		: "";
	const choice = choices.find((entry) => entry.value === picked);
	const selected = choice?.value ?? current;
	const refresh = () =>
		queryClient.invalidateQueries({
			queryKey: osQuery.adapterBindings.key({ type: "query" }),
		});

	const bind = useMutation({
		mutationFn: (next: SecretChoice) =>
			osApi.adapterBindings.set({
				adapterId,
				appId,
				configPath: slot.configKey,
				secretId: next.secretId,
				secretScope: next.scope,
			}),
		onSuccess: () => {
			setPicked("");
			toast.success(`${slot.label} secret bound`);
		},
		onError: () => toast.error(`Failed to bind ${slot.label}`),
		onSettled: refresh,
	});
	const unbind = useMutation({
		mutationFn: () =>
			osApi.adapterBindings.deleteByPath({
				adapterId,
				configPath: slot.configKey,
			}),
		onSuccess: () => {
			setPicked("");
			toast.success(`${slot.label} secret unbound`);
		},
		onError: () => toast.error(`Failed to unbind ${slot.label}`),
		onSettled: refresh,
	});
	const busy = bind.isPending || unbind.isPending;
	const denied = canManage ? undefined : APPS_MANAGE_DENIED_REASON;

	return (
		<li className="flex flex-col gap-1">
			<div className="flex flex-wrap items-center gap-2">
				<Text as="span" role="body" weight="medium">
					{slot.label}
				</Text>
				<Text as="span" role="label" tone="mono">
					{slot.configKey}
				</Text>
				<Badge variant={slot.required ? "secondary" : "outline"}>
					{slot.required ? "Required" : "Optional"}
				</Badge>
			</div>
			<Text as="p" role="label" tone="secondary" className="m-0">
				{slot.description}
			</Text>
			<div className="flex flex-wrap items-center gap-2">
				<Select<string>
					value={selected}
					disabled={!canManage || busy}
					onValueChange={(value) => setPicked(value ?? "")}
				>
					<SelectTrigger
						aria-label={`Secret for ${slot.label}`}
						title={denied}
						className="min-w-0 max-w-full flex-1"
					>
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						{!boundBinding && <SelectItem value="">No secret</SelectItem>}
						{boundBinding &&
							!choices.some((entry) => entry.value === current) && (
								<SelectItem value={current}>
									{boundBinding.secretName ?? "Deleted secret"}
								</SelectItem>
							)}
						{choices.map((entry) => (
							<SelectItem key={entry.value} value={entry.value}>
								{entry.label}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
				<Button
					size="sm"
					aria-label={`Bind secret to ${slot.label}`}
					title={denied}
					loading={bind.isPending}
					disabled={!canManage || busy || !choice || selected === current}
					onClick={() => choice && bind.mutate(choice)}
				>
					Bind
				</Button>
				<Button
					size="sm"
					variant="outline"
					aria-label={`Unbind secret from ${slot.label}`}
					title={denied}
					loading={unbind.isPending}
					disabled={!canManage || busy || !boundBinding}
					onClick={() => unbind.mutate()}
				>
					Unbind
				</Button>
			</div>
		</li>
	);
}
