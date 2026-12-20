import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type {
	BindingSlot,
	SecretScope,
} from "@tedix/api-contract/schemas/adapter-binding-slots";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	LoadError,
} from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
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
import { osApi } from "@/lib/api";
import { APPS_MANAGE_DENIED_REASON } from "@/lib/app-permissions";
import { osQuery } from "@/lib/os-query-options";

export interface SecretChoice {
	value: string;
	label: string;
	scope: SecretScope;
	secretId: string;
}

export const choiceValue = (scope: SecretScope, secretId: string) =>
	`${scope}:${secretId}`;

export function ValidationSummary({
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

export function SlotRow({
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
