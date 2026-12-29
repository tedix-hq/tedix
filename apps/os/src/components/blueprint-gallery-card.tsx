import type { OsBlueprintGalleryItem } from "@tedix/api-contract/schemas/os-blueprint-gallery";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import {
	LoadError,
	Alert,
	AlertDescription,
	AlertTitle,
} from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { ClipboardText } from "@/components/kumo/clipboard-text";
import { errorMessage } from "@/lib/orpc-error";
import { blueprintShareUrl } from "@/components/blueprint-landing-page";
import { IconFrame } from "@/components/kumo/icon-frame";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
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
				additions={
					blueprint
						? {
								apps: blueprint.apps.map((app) => app.name),
								documents: blueprint.needs.outputs.map(
									(output) => output.title,
								),
								skills: blueprint.needs.skills.map((skill) => skill.slug),
							}
						: undefined
				}
				nameFieldLabel={`Workspace name for ${item.name}`}
				successNote="The template was copied into your organization."
				request={async (workspaceName) => {
					const result =
						await osApi.osWorkspaces.blueprints.instantiateFromGallery({
							blueprintId: item.id,
							workspaceName,
						});
					queryClient.invalidateQueries({
						queryKey: osQueryKeys.blueprints(),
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
