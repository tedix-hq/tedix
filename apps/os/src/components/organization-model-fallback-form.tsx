import { useId, useState } from "react";
import { isLocalSession } from "@/lib/local-inference";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	ModelFallbackPolicySchema,
	PLATFORM_MODEL_FALLBACK,
	type ModelFallbackPolicy,
} from "@tedix/api-contract/schemas/model-fallback";
import { LoadError, Alert, AlertDescription } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import {
	SettingsSection,
	SettingsSectionContent,
	SectionHeader,
	SectionHeading,
	SectionTitle,
	SectionDescription,
} from "@/components/kumo/page";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { modelCatalogQueryOptions } from "@/lib/query-options/tedis";
import { osQueryKeys } from "@/lib/os-query-options";
import { errorMessage } from "@/lib/orpc-error";

function toPolicyDraft(policy: ModelFallbackPolicy) {
	return {
		...structuredClone(policy),
		maxTransitions: String(policy.maxTransitions),
	};
}

export function OrganizationModelFallbackForm({
	organizationId,
	initialPolicy,
}: {
	organizationId: string;
	initialPolicy: ModelFallbackPolicy | null | undefined;
}) {
	const [policy, setPolicy] = useState(() =>
		toPolicyDraft(initialPolicy ?? PLATFORM_MODEL_FALLBACK),
	);
	const [inherited, setInherited] = useState(!initialPolicy);
	const [confirmingDefault, setConfirmingDefault] = useState(false);
	const id = useId();
	const queryClient = useQueryClient();
	const catalog = useQuery({
		...modelCatalogQueryOptions(),
		staleTime: 60_000,
	});
	const models = (catalog.data?.models ?? []).filter(
		(model) =>
			["azure-openai", "workers-ai", "cloudflare"].includes(model.provider) &&
			(model.selectable || Boolean(policy.ladder[model.ref])),
	);
	const maximumIsEmpty = policy.maxTransitions === "";
	const validation = maximumIsEmpty
		? null
		: ModelFallbackPolicySchema.safeParse({
				...policy,
				maxTransitions: Number(policy.maxTransitions),
			});
	const save = useMutation({
		mutationFn: (next: ModelFallbackPolicy | null) =>
			osApi.organizations.update({
				organizationId,
				metadata: { modelFallback: next },
			}),
		onSuccess: async () => {
			await queryClient.invalidateQueries({
				queryKey: osQueryKeys.organizationDetail(),
			});
		},
	});
	const resettingToDefault = save.isPending && save.variables === null;
	const savingPolicy = save.isPending && save.variables !== null;
	function usePlatformDefault() {
		save.mutate(null, {
			onSuccess: () => {
				setPolicy(toPolicyDraft(PLATFORM_MODEL_FALLBACK));
				setInherited(true);
				setConfirmingDefault(false);
			},
		});
	}
	function nextCandidate(primaryRef: string) {
		return models.find(
			(candidate) =>
				candidate.allowed &&
				candidate.selectable &&
				candidate.ref !== primaryRef &&
				!policy.ladder[primaryRef]?.includes(candidate.ref),
		);
	}
	function edit(next: ReturnType<typeof toPolicyDraft>) {
		setPolicy(next);
		setInherited(false);
		save.reset();
	}
	return (
		<SettingsSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Backup models</SectionTitle>
					<SectionDescription>
						{isLocalSession()
							? "When a model cannot answer,"
							: "When a model cannot answer because its provider is out of credits, over its limit or not responding,"}{" "}
						Tedix tries the backup models below in order. Each switch is shown
						on the run. A tedi set to one fixed model, or to a region, keeps to
						that.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent className="grid min-w-0 gap-4">
				{catalog.isError && (
					<LoadError
						title="Could not load the list of models"
						help="Try again before you save."
						error={catalog.error}
						onRetry={() => {
							void catalog.refetch();
						}}
						retrying={catalog.isFetching}
					/>
				)}
				<Text role="label" tone="secondary">
					{inherited
						? "Using the Tedix default"
						: "Using your organization’s own list"}
				</Text>
				<div className="grid min-w-0 gap-2">
					<Label htmlFor={`${id}-cap`}>
						<span id={`${id}-cap-label`}>
							How many times Tedix may switch model for one reply
						</span>
					</Label>
					<Input
						id={`${id}-cap`}
						aria-labelledby={`${id}-cap-label`}
						aria-invalid={maximumIsEmpty}
						aria-describedby={maximumIsEmpty ? `${id}-cap-required` : undefined}
						type="number"
						min={0}
						max={5}
						value={policy.maxTransitions}
						disabled={save.isPending}
						onChange={(event) =>
							edit({ ...policy, maxTransitions: event.target.value })
						}
					/>
					<Text role="label" tone="secondary">
						Enter 0 to never switch. Once a reply has started, Tedix does not
						switch.
					</Text>
				</div>
				{maximumIsEmpty && (
					<Alert variant="destructive">
						<AlertDescription id={`${id}-cap-required`}>
							Enter how many times Tedix may switch, from 0 to 5.
						</AlertDescription>
					</Alert>
				)}
				{catalog.isPending && (
					<Skeleton
						className="h-9 w-full"
						role="status"
						aria-label="Loading the list of models"
					/>
				)}
				{catalog.data && models.length === 0 && (
					<Alert>
						<AlertDescription>
							This organization has no models that can be used as a backup.
						</AlertDescription>
					</Alert>
				)}
				{models.map((primary) => (
					<div key={primary.ref} className="grid min-w-0 gap-2">
						<Text as="h3" role="body" weight="medium">
							{primary.label}
						</Text>
						{(policy.ladder[primary.ref] ?? []).map((ref, index) => (
							<div
								key={`${primary.ref}-${index}`}
								className="flex flex-wrap items-center gap-2"
							>
								<Text role="label" tone="secondary">
									{index + 1}.
								</Text>
								<Select
									value={ref}
									disabled={save.isPending}
									onValueChange={(value) => {
										if (!value) return;
										const next = [...(policy.ladder[primary.ref] ?? [])];
										next[index] = String(value);
										edit({
											...policy,
											ladder: { ...policy.ladder, [primary.ref]: next },
										});
									}}
								>
									<SelectTrigger
										aria-label={`${primary.label} backup ${index + 1}`}
									>
										<SelectValue>
											{models.find((candidate) => candidate.ref === ref)
												?.label ?? ref}
										</SelectValue>
									</SelectTrigger>
									<SelectContent>
										{models
											.filter((candidate) => candidate.ref !== primary.ref)
											.map((candidate) => (
												<SelectItem
													key={candidate.ref}
													value={candidate.ref}
													disabled={!candidate.allowed || !candidate.selectable}
												>
													{candidate.label}
												</SelectItem>
											))}
									</SelectContent>
								</Select>
								<Button
									variant="secondary"
									aria-label={`Remove ${
										models.find((candidate) => candidate.ref === ref)?.label ??
										ref
									} as ${primary.label} backup ${index + 1}`}
									disabled={save.isPending}
									onClick={() =>
										edit({
											...policy,
											ladder: {
												...policy.ladder,
												[primary.ref]: (
													policy.ladder[primary.ref] ?? []
												).filter((_, i) => i !== index),
											},
										})
									}
								>
									Remove
								</Button>
							</div>
						))}
						<Button
							className="justify-self-start"
							variant="secondary"
							disabled={
								save.isPending ||
								(policy.ladder[primary.ref]?.length ?? 0) >= 5 ||
								!nextCandidate(primary.ref)
							}
							onClick={() => {
								const next = nextCandidate(primary.ref);
								if (next)
									edit({
										...policy,
										ladder: {
											...policy.ladder,
											[primary.ref]: [
												...(policy.ladder[primary.ref] ?? []),
												next.ref,
											],
										},
									});
							}}
						>
							Add a backup for {primary.label}
						</Button>
					</div>
				))}
				{validation && !validation.success && (
					<Alert variant="destructive">
						<AlertDescription>
							{validation.error.issues.map((issue) => issue.message).join(". ")}
						</AlertDescription>
					</Alert>
				)}
				{save.isError && save.variables !== null && (
					<Alert variant="destructive">
						<AlertDescription>
							{errorMessage(
								save.error,
								"Could not save the backup models. Try again.",
							)}
						</AlertDescription>
					</Alert>
				)}
				{save.isSuccess && <Text role="label">Backup models saved.</Text>}
				<div className="flex flex-wrap gap-2">
					<Button
						loading={savingPolicy}
						disabled={
							!validation?.success ||
							resettingToDefault ||
							!catalog.data ||
							models.length === 0
						}
						onClick={() => {
							if (validation?.success) save.mutate(validation.data);
						}}
					>
						Save backup models
					</Button>
					<Button
						variant="secondary"
						loading={resettingToDefault}
						disabled={savingPolicy}
						onClick={() => {
							save.reset();
							setConfirmingDefault(true);
						}}
					>
						Use the Tedix default
					</Button>
				</div>
				<ConfirmDialog
					open={confirmingDefault}
					onOpenChange={setConfirmingDefault}
					title="Use the Tedix default?"
					description="This replaces your organization’s backup models with the Tedix default. Nothing changes until you confirm."
					confirmLabel="Use the Tedix default"
					pendingLabel="Saving…"
					retryLabel="Try again"
					isPending={resettingToDefault}
					error={save.variables === null ? save.error : undefined}
					onConfirm={usePlatformDefault}
				/>
			</SettingsSectionContent>
		</SettingsSection>
	);
}
