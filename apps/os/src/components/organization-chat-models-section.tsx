import { useId, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	CHAT_MODEL_DISPLAY_NAME_LIMIT,
	CHAT_MODEL_NOTE_LIMIT,
	OrganizationChatModelPreferencesSchema,
	type OrganizationChatModelPreferences,
} from "@tedix/api-contract/schemas/model-catalog-preferences";
import type { ModelCatalogModel } from "@tedix/api-contract/schemas/model-catalog-projection";
import { indexModelsDev } from "@tedix/api-contract/utils/models-dev";
import { Alert, AlertDescription, LoadError } from "@/components/kumo/alert";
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
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { ListSkeleton } from "@/components/list-skeleton";
import { SearchInput } from "@/components/kumo/search-input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import {
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
	SettingsSection,
	SettingsSectionContent,
} from "@/components/kumo/page";
import { Switch } from "@/components/kumo/switch";
import { Text } from "@/components/kumo/text";
import { chatProviderName, chatModelFilter } from "@/lib/model-selection";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { modelCatalogQueryOptions } from "@/lib/query-options/tedis";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";

const PLATFORM_DEFAULT = "__platform_default__";
const ALL_PROVIDERS = "__all_providers__";
type ModelPresentations = NonNullable<
	OrganizationChatModelPreferences["presentationByRef"]
>;

/** Chat models people can pick: active in the catalog, whether or not this organization hid them. */
function managedModels(models: readonly ModelCatalogModel[]) {
	return models.filter(
		(model) =>
			model.lifecycle === "active" &&
			(model.selectable || model.hiddenByOrganization),
	);
}

/** Swap a model with its neighbour of the same provider, keeping other providers where they are. */
function moveWithinProvider(
	models: readonly { ref: string; provider: string }[],
	ref: string,
	direction: -1 | 1,
): string[] {
	const refs = models.map((model) => model.ref);
	const from = models.findIndex((model) => model.ref === ref);
	if (from < 0) return refs;
	const provider = models[from]!.provider;
	let to = from + direction;
	while (to >= 0 && to < models.length && models[to]!.provider !== provider)
		to += direction;
	if (to < 0 || to >= models.length) return refs;
	[refs[from], refs[to]] = [refs[to]!, refs[from]!];
	return refs;
}

export function OrganizationChatModelsSection({
	organizationId,
	initialPreferences,
}: {
	organizationId: string;
	initialPreferences: OrganizationChatModelPreferences | null | undefined;
}) {
	const catalog = useQuery({
		...modelCatalogQueryOptions(),
		staleTime: 60_000,
	});
	return (
		<SettingsSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Chat models</SectionTitle>
					<SectionDescription>
						Choose which models people in your organization can pick for a new
						chat, set their order and default, and give each model a display
						name and a short note. Hiding a model does not stop tedis that
						already use it.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent className="grid min-w-0 gap-4">
				{catalog.isError && (
					<LoadError
						title="Chat models could not be loaded"
						help="Try again before changing this list."
						error={catalog.error}
						onRetry={() => {
							void catalog.refetch();
						}}
						retrying={catalog.isFetching}
					/>
				)}
				{catalog.isPending && (
					<div
						role="status"
						aria-label="Loading chat models"
						className="grid gap-4"
					>
						<ListSkeleton rows={1} rowClassName="h-9" />
						<ListSkeleton rows={4} rowClassName="h-24" />
					</div>
				)}
				{catalog.data && (
					<ChatModelsEditor
						// Reload the editor when the saved list changes.
						key={`${organizationId}|${JSON.stringify(initialPreferences)}|${managedModels(
							catalog.data.models,
						)
							.map((model) => `${model.ref}:${model.hiddenByOrganization}`)
							.join(",")}`}
						organizationId={organizationId}
						models={managedModels(catalog.data.models)}
						defaultRef={initialPreferences?.defaultRef ?? null}
						savedPresentations={initialPreferences?.presentationByRef}
					/>
				)}
			</SettingsSectionContent>
		</SettingsSection>
	);
}

function ChatModelsEditor({
	organizationId,
	models,
	defaultRef,
	savedPresentations,
}: {
	organizationId: string;
	models: readonly ModelCatalogModel[];
	defaultRef: string | null;
	savedPresentations?: ModelPresentations;
}) {
	const id = useId();
	const queryClient = useQueryClient();
	const [order, setOrder] = useState(() => models.map((model) => model.ref));
	const [hidden, setHidden] = useState(
		() =>
			new Set(
				models
					.filter((model) => model.hiddenByOrganization)
					.map((model) => model.ref),
			),
	);
	const [chosenDefault, setChosenDefault] = useState<string | null>(defaultRef);
	const [presentations, setPresentations] = useState<ModelPresentations>(
		() => savedPresentations ?? {},
	);
	const [search, setSearch] = useState("");
	const [providerFilter, setProviderFilter] = useState(ALL_PROVIDERS);
	const modelsDev = useQuery({
		...osQuery.modelCatalog.listProviderModels.queryOptions({ input: {} }),
		staleTime: 5 * 60_000,
	});
	const byRef = new Map(models.map((model) => [model.ref, model]));
	const details = useMemo(
		() => indexModelsDev(modelsDev.data?.models ?? []),
		[modelsDev.data?.models],
	);
	const retired = (model: ModelCatalogModel | undefined) => {
		const source = model?.modelsDev ?? model;
		return !!source && details.isRetired(source.provider, source.modelId);
	};
	const ordered = order.flatMap((ref) => byRef.get(ref) ?? []);
	const providers = [...new Set(ordered.map((model) => model.provider))];
	const matches = chatModelFilter(search);
	const visibleGroups = providers
		.filter(
			(provider) =>
				providerFilter === ALL_PROVIDERS || provider === providerFilter,
		)
		.map((provider) => {
			const providerModels = ordered.filter(
				(model) => model.provider === provider,
			);
			const rows = providerModels
				.map((model, position) => ({ model, position }))
				.filter(({ model }) =>
					matches({ ...model, presentation: presentations[model.ref] }),
				);
			return { provider, rows, modelCount: providerModels.length };
		})
		.filter(({ rows }) => rows.length > 0);

	const preferences: OrganizationChatModelPreferences = {
		hiddenRefs: order.filter((ref) => hidden.has(ref)),
		order,
		defaultRef:
			chosenDefault && !hidden.has(chosenDefault) ? chosenDefault : null,
		presentationByRef: Object.fromEntries(
			Object.entries(presentations).flatMap(([ref, draft]) => {
				const displayName = draft.displayName?.trim() || undefined;
				const note = draft.note?.trim() || undefined;
				return displayName || note ? [[ref, { displayName, note }]] : [];
			}),
		),
	};
	const validation =
		OrganizationChatModelPreferencesSchema.safeParse(preferences);
	const save = useMutation({
		mutationFn: (next: OrganizationChatModelPreferences | null) =>
			osApi.organizations.update({
				organizationId,
				metadata: { chatModels: next },
			}),
		onSuccess: async () => {
			await Promise.all([
				queryClient.invalidateQueries({
					queryKey: osQueryKeys.organizationDetail(),
				}),
				queryClient.invalidateQueries({ queryKey: osQueryKeys.modelCatalog() }),
			]);
		},
	});
	function edit(change: () => void) {
		change();
		save.reset();
	}
	function editPresentation(
		ref: string,
		field: "displayName" | "note",
		value: string,
	) {
		edit(() =>
			setPresentations((current) => ({
				...current,
				[ref]: { ...current[ref], [field]: value },
			})),
		);
	}
	const defaultChoices = ordered.filter(
		(model) => !hidden.has(model.ref) && model.allowed,
	);
	const defaultLabel =
		defaultChoices.find((model) => model.ref === chosenDefault)?.label ??
		"Platform default";

	return (
		<>
			<div className="grid min-w-0 gap-2">
				<Label htmlFor={`${id}-default`}>Default chat model</Label>
				<Select
					value={
						chosenDefault && !hidden.has(chosenDefault)
							? chosenDefault
							: PLATFORM_DEFAULT
					}
					disabled={save.isPending}
					onValueChange={(value) =>
						edit(() =>
							setChosenDefault(
								!value || value === PLATFORM_DEFAULT ? null : String(value),
							),
						)
					}
				>
					<SelectTrigger id={`${id}-default`} aria-label="Default chat model">
						<SelectValue>{defaultLabel}</SelectValue>
					</SelectTrigger>
					<SelectContent>
						<SelectItem value={PLATFORM_DEFAULT}>Platform default</SelectItem>
						{defaultChoices.map((model) => (
							<SelectItem key={model.ref} value={model.ref}>
								{model.label}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
				<Text role="label" tone="secondary">
					New chats start on this model unless the person picks another.
				</Text>
				{chosenDefault && retired(byRef.get(chosenDefault)) && (
					<Alert variant="destructive" role="status">
						<AlertDescription>
							models.dev no longer lists {defaultLabel}, so its vendor may have
							retired it. New chats on it may fail. Choose another default
							model.
						</AlertDescription>
					</Alert>
				)}
			</div>
			{ordered.length > 0 && (
				<div className="flex flex-wrap items-center gap-2">
					<SearchInput
						containerClassName="min-w-0 flex-1 sm:max-w-72"
						aria-label="Search chat models"
						placeholder="Search chat models"
						value={search}
						onChange={(event) => setSearch(event.target.value)}
					/>
					<Select
						value={providerFilter}
						onValueChange={(value) => setProviderFilter(value ?? ALL_PROVIDERS)}
					>
						<SelectTrigger
							className="max-w-full"
							aria-label="Filter chat models by provider"
						>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value={ALL_PROVIDERS}>All providers</SelectItem>
							{providers.map((provider) => (
								<SelectItem key={provider} value={provider}>
									{chatProviderName(provider)}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</div>
			)}
			{visibleGroups.map(({ provider, rows, modelCount }) => (
				<div key={provider} className="grid min-w-0 gap-2">
					<Text as="strong" role="body">
						{chatProviderName(provider)}
					</Text>
					<ul className="grid min-w-0 gap-2">
						{rows.map(({ model, position }) => {
							const isHidden = hidden.has(model.ref);
							return (
								<li
									key={model.ref}
									className="flex min-w-0 flex-wrap items-center gap-2"
								>
									<Switch
										aria-label={`Show ${model.label}`}
										checked={!isHidden}
										disabled={save.isPending}
										onCheckedChange={(shown) =>
											edit(() =>
												setHidden((current) => {
													const next = new Set(current);
													if (shown) next.delete(model.ref);
													else next.add(model.ref);
													return next;
												}),
											)
										}
									/>
									<div className="grid min-w-0 flex-1">
										<Text role="body" title={model.modelId}>
											{model.label}
											{retired(model) && " (Retired?)"}
										</Text>
										{!model.allowed && model.deniedBy && (
											<Text role="label" tone="secondary">
												Not available now: {model.deniedBy.detail}
											</Text>
										)}
									</div>
									<Button
										variant="secondary"
										size="sm"
										aria-label={`Move ${model.label} up`}
										disabled={save.isPending || position === 0}
										onClick={() =>
											edit(() =>
												setOrder(moveWithinProvider(ordered, model.ref, -1)),
											)
										}
									>
										Up
									</Button>
									<Button
										variant="secondary"
										size="sm"
										aria-label={`Move ${model.label} down`}
										disabled={save.isPending || position === modelCount - 1}
										onClick={() =>
											edit(() =>
												setOrder(moveWithinProvider(ordered, model.ref, 1)),
											)
										}
									>
										Down
									</Button>
									<div className="grid min-w-0 basis-full gap-2 sm:grid-cols-2">
										<label className="grid gap-1">
											<Text as="span" role="label">
												Display name
											</Text>
											<Input
												aria-label={`Display name for ${model.label}`}
												value={presentations[model.ref]?.displayName ?? ""}
												placeholder={model.label}
												maxLength={CHAT_MODEL_DISPLAY_NAME_LIMIT}
												disabled={save.isPending}
												onChange={(event) =>
													editPresentation(
														model.ref,
														"displayName",
														event.target.value,
													)
												}
											/>
										</label>
										<label className="grid gap-1">
											<Text as="span" role="label">
												Note
											</Text>
											<Input
												aria-label={`Note for ${model.label}`}
												value={presentations[model.ref]?.note ?? ""}
												maxLength={CHAT_MODEL_NOTE_LIMIT}
												disabled={save.isPending}
												onChange={(event) =>
													editPresentation(
														model.ref,
														"note",
														event.target.value,
													)
												}
											/>
										</label>
									</div>
								</li>
							);
						})}
					</ul>
				</div>
			))}
			{visibleGroups.length === 0 && (
				<Text role="label" tone="secondary" aria-live="polite">
					{ordered.length === 0
						? "No chat models are available."
						: "No chat models match your filters."}
				</Text>
			)}
			{!validation.success && (
				<Alert variant="destructive">
					<AlertDescription>
						{validation.error.issues.map((issue) => issue.message).join(". ")}
					</AlertDescription>
				</Alert>
			)}
			{save.isError && (
				<Alert variant="destructive">
					<AlertDescription>
						{errorMessage(save.error, "Chat models could not be saved.")}
					</AlertDescription>
				</Alert>
			)}
			{save.isSuccess && <Text role="label">Chat models saved.</Text>}
			<div className="flex flex-wrap gap-2">
				<Button
					disabled={!validation.success}
					loading={save.isPending}
					onClick={() => {
						if (validation.success) save.mutate(validation.data);
					}}
				>
					Save chat models
				</Button>
				<AlertDialog>
					<AlertDialogTrigger
						render={<Button variant="secondary" disabled={save.isPending} />}
					>
						Show every model
					</AlertDialogTrigger>
					<AlertDialogContent size="sm">
						<AlertDialogHeader>
							<AlertDialogTitle>Show every model?</AlertDialogTitle>
							<AlertDialogDescription>
								This saves now and resets the order, hidden models and default
								chat model. Display names and notes are kept. Unsaved edits in
								this editor are discarded.
							</AlertDialogDescription>
						</AlertDialogHeader>
						<AlertDialogFooter>
							<AlertDialogCancel>Cancel</AlertDialogCancel>
							<AlertDialogAction
								onClick={() =>
									save.mutate(
										savedPresentations
											? {
													hiddenRefs: [],
													order: [],
													defaultRef: null,
													presentationByRef: savedPresentations,
												}
											: null,
									)
								}
							>
								Show every model
							</AlertDialogAction>
						</AlertDialogFooter>
					</AlertDialogContent>
				</AlertDialog>
			</div>
		</>
	);
}
