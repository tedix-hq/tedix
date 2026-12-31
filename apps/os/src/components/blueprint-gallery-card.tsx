import type { OsBlueprintGalleryItem } from "@tedix/api-contract/schemas/os-blueprint-gallery";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import {
	LoadError,
	Alert,
	AlertDescription,
	AlertTitle,
} from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { ClipboardText } from "@/components/kumo/clipboard-text";
import { errorMessage, orpcErrorCode } from "@/lib/orpc-error";
import { blueprintShareUrl } from "@/components/blueprint-landing-page";
import { IconFrame } from "@/components/kumo/icon-frame";
import { KumoSelect } from "@/components/kumo/select";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { activeWorkspacesQueryOptions } from "@/lib/query-options/workspaces";
import { useOsFormattingPreferences, formatCount } from "@/lib/format";
import { SURFACE_ICONS } from "@/lib/surface-icons";
import { absoluteTime, relativeTime } from "@/lib/time";
import {
	InstantiateForm,
	TemplateAppAlternative,
	TemplateWorkspaceCreation,
} from "./blueprint-instantiate-form";

const BlueprintIcon = SURFACE_ICONS.blueprints;

export function GalleryCard({
	item,
	preview,
	children,
}: {
	item: OsBlueprintGalleryItem;
	preview: ReactNode;
	children?: ReactNode;
}) {
	useOsFormattingPreferences();
	return (
		<Surface render={<li />} className="blueprint-gallery-card overflow-hidden">
			{preview}
			<div className="flex items-start gap-3 px-3 pt-3">
				<IconFrame aria-hidden size="sm">
					<BlueprintIcon size={16} />
				</IconFrame>
				<div className="flex min-w-0 flex-1 flex-col gap-1">
					<Text as="strong" role="body" tone="strong" weight="medium" truncate>
						{item.name}
					</Text>
					<Text
						as="span"
						role="label"
						tone="secondary"
						className="flex flex-wrap items-center gap-x-2 gap-y-1"
					>
						<span>by {item.organizationName}</span>
						<span>
							· {formatCount(item.gadgetCount)}{" "}
							{item.gadgetCount === 1 ? "app" : "apps"}
						</span>
						{item.publishedAt && (
							<span>
								· published{" "}
								<time
									dateTime={item.publishedAt}
									title={absoluteTime(item.publishedAt)}
								>
									{relativeTime(item.publishedAt)}
								</time>
							</span>
						)}
					</Text>
					{item.description && (
						<Text as="span" role="label" tone="secondary">
							{item.description}
						</Text>
					)}
					{item.featured && (
						<span>
							<Badge variant="outline">Featured</Badge>
						</span>
					)}
				</div>
			</div>
			<div className="grid min-w-0 gap-1 px-3 pt-2">
				<Text as="span" role="label" tone="secondary">
					Share link
				</Text>
				<ClipboardText
					text={blueprintShareUrl(
						typeof window === "undefined" ? "" : window.location.origin,
						item.id,
					)}
					className="w-full min-w-0"
				/>
			</div>
			{children ? <div className="px-3 pt-2 pb-3">{children}</div> : null}
		</Surface>
	);
}

export function GalleryInstallForm({ item }: { item: OsBlueprintGalleryItem }) {
	return (
		<TemplateWorkspaceCreation
			appAlternative={
				item.gadgetCount === 1 && <GalleryStarterAlternative item={item} />
			}
		>
			<GalleryWorkspaceForm item={item} />
		</TemplateWorkspaceCreation>
	);
}

function GalleryStarterAlternative({ item }: { item: OsBlueprintGalleryItem }) {
	const { data } = useQuery({
		...osQuery.osWorkspaces.blueprints.galleryStarter.queryOptions({
			input: { blueprintId: item.id },
		}),
		retry: false,
	});
	return data ? <TemplateAppAlternative name={data.starter.name} /> : null;
}

function GalleryWorkspaceForm({ item }: { item: OsBlueprintGalleryItem }) {
	const queryClient = useQueryClient();
	const page = useQuery({
		...osQuery.osWorkspaces.blueprints.galleryPage.queryOptions({
			input: { blueprintId: item.id },
		}),
		retry: false,
	});
	const blueprint = page.data?.blueprint;
	const sheetInputs = blueprint?.sheetInputs ?? [];
	const [choices, setChoices] = useState<Record<string, string>>({});
	const sheets = useQuery({
		...osQuery.osWorkspaces.outputs.library.queryOptions({
			input: { kind: "sheet", status: "active", limit: 200 },
		}),
		enabled: sheetInputs.length > 0,
	});
	const workspaces = useQuery({
		...activeWorkspacesQueryOptions(),
		enabled: sheetInputs.length > 0,
	});
	const organizationWorkspaces = new Set(
		workspaces.data?.items
			.filter(({ visibility }) => visibility === "org")
			.map(({ id }) => id),
	);
	const sheetOptions = (sheets.data?.items ?? []).flatMap(
		({ output, workspace, preview }) =>
			workspace &&
			organizationWorkspaces.has(workspace.id) &&
			preview.kind !== "unavailable"
				? [{ value: output.id, label: `${output.title} · ${workspace.name}` }]
				: [],
	);
	const sheetFields = sheetInputs.map((field) => ({
		...field,
		source: choices[field.slot] ?? (field.sampleAvailable ? "sample" : ""),
	}));
	const sheetsReady = sheetFields.every(({ source, sampleAvailable }) =>
		source === "sample"
			? sampleAvailable
			: sheetOptions.some(({ value }) => value === source),
	);
	const missingResources =
		blueprint?.needs.resources.filter(
			({ label, providerId }) =>
				providerId !== "tedix" ||
				!sheetInputs.some((sheet) => sheet.label === label),
		) ?? [];
	return (
		<>
			{page.isError && (
				<LoadError
					title="Template setup details could not be loaded."
					error={page.error}
					onRetry={page.refetch}
					retrying={page.isFetching}
				/>
			)}
			<InstantiateForm
				inputsReady={
					Boolean(blueprint) && sheetsReady && missingResources.length === 0
				}
				inputs={
					<>
						{sheetInputs.length > 0 && (
							<Text role="label" tone="secondary">
								Everyone in your organization can open the new workspace. You
								can choose a sheet from a workspace that is shared with the
								organization. Sheets kept in Chats or another private workspace
								are not listed. The new workspace gets a copy of the sheet as it
								is now. Later edits to the original will not update the copy.
							</Text>
						)}
						{sheetFields.map(({ slot, label, sampleAvailable, source }) => (
							<KumoSelect
								key={slot}
								id={`gallery-${item.id}-${slot}`}
								label={label}
								value={source || null}
								placeholder="Choose a sheet"
								items={[
									...(sampleAvailable
										? [{ value: "sample", label: "Use sample data" }]
										: []),
									...sheetOptions,
								]}
								onValueChange={(value) => {
									if (value)
										setChoices((current) => ({ ...current, [slot]: value }));
								}}
								disabled={!sampleAvailable && sheetOptions.length === 0}
							/>
						))}
						{sheetInputs.length > 0 &&
							(sheets.isError || workspaces.isError) && (
								<LoadError
									title="Existing sheets could not be loaded."
									error={sheets.error ?? workspaces.error}
									onRetry={() => {
										if (sheets.isError) void sheets.refetch();
										if (workspaces.isError) void workspaces.refetch();
									}}
									retrying={sheets.isFetching || workspaces.isFetching}
								/>
							)}
						{sheetInputs.length > 0 &&
							sheets.isSuccess &&
							workspaces.isSuccess &&
							sheetOptions.length === 0 && (
								<Text role="label" tone="secondary">
									No sheets were found in workspaces shared with the
									organization.
								</Text>
							)}
						{missingResources.length > 0 && (
							<Text role="label" tone="error">
								This template also needs{" "}
								{missingResources.map(({ label }) => label).join(", ")}. Ask the
								publisher for a version you can set up from Explore.
							</Text>
						)}
					</>
				}
				describeFailure={(error) =>
					orpcErrorCode(error) === "UNPROCESSABLE_CONTENT"
						? "This template needs resources that aren't ready in your organization. Ask the publisher which resources to set up, then try again."
						: errorMessage(
								error,
								"Could not create a workspace from this template.",
							)
				}
				additions={
					blueprint
						? {
								apps: blueprint.apps.map((app) => app.name),
								documents: blueprint.needs.outputs
									.map((output) => output.title)
									.concat(
										blueprint.starterPreview
											? [
													...blueprint.starterPreview.documents,
													"Onboarding setup",
												]
											: [],
									),
								tasks: blueprint.starterPreview?.tasks,
								skills: blueprint.needs.skills.map((skill) => skill.slug),
							}
						: undefined
				}
				nameFieldLabel={`Workspace name for ${item.name}`}
				successNote="The template was copied into your organization."
				starterRevisionId={blueprint?.starterPreview?.revisionId}
				request={async (workspaceName, _resourceBindings, starterSetup) => {
					const result =
						await osApi.osWorkspaces.blueprints.instantiateFromGallery({
							blueprintId: item.id,
							workspaceName,
							...(starterSetup && { starterSetup }),
							sheetInputs: sheetFields.map(({ slot, source }) => ({
								slot,
								source,
							})),
						});
					void queryClient.invalidateQueries({
						queryKey: osQueryKeys.blueprints(),
					});
					void queryClient.invalidateQueries({
						queryKey: osQueryKeys.workspaces(),
					});
					void queryClient.invalidateQueries({
						queryKey: osQueryKeys.outputs(),
					});
					return result;
				}}
			/>
		</>
	);
}

export function GalleryFeaturedToggle({
	item,
}: {
	item: OsBlueprintGalleryItem;
}) {
	const queryClient = useQueryClient();
	const setFeatured = useMutation({
		mutationFn: (featured: boolean) =>
			osApi.osWorkspaces.blueprints.setFeatured({
				blueprintId: item.id,
				featured,
			}),
		onSuccess: () =>
			queryClient.invalidateQueries({ queryKey: osQueryKeys.blueprints() }),
	});
	return (
		<div className="grid gap-2">
			<Button
				size="sm"
				variant="outline"
				loading={setFeatured.isPending}
				disabled={setFeatured.isPending}
				onClick={() => setFeatured.mutate(!item.featured)}
			>
				{setFeatured.isPending
					? "Saving…"
					: item.featured
						? "Remove from Featured"
						: "Add to Featured"}
			</Button>
			{setFeatured.isError && (
				<Alert variant="destructive">
					<AlertTitle>Updating Featured failed</AlertTitle>
					<AlertDescription>
						{errorMessage(
							setFeatured.error,
							"Could not change whether this template is featured.",
						)}
					</AlertDescription>
				</Alert>
			)}
		</div>
	);
}
