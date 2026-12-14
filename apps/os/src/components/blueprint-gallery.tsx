import type { OsBlueprintGalleryItem } from "@tedix/api-contract/schemas/os-blueprint-gallery";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useState } from "react";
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
import {
	PageSection,
	PageToolbar,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { SearchInput } from "@/components/kumo/search-input";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { ListEmpty, ListState } from "@/components/list-state";
import { osApi } from "@/lib/api";
import {
	BLUEPRINT_GALLERY_LIMIT,
	blueprintGalleryQueryOptions,
} from "@/lib/query-options/workspaces";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { useOsFormattingPreferences, formatCount } from "@/lib/format";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { SURFACE_ICONS } from "@/lib/surface-icons";
import { absoluteTime, relativeTime } from "@/lib/time";
import { InstantiateForm } from "./blueprint-instantiate-form";

const BlueprintIcon = SURFACE_ICONS.blueprints;

function GalleryEmpty() {
	return (
		<ListEmpty
			icon={<BlueprintIcon size={20} />}
			title="The gallery is empty"
			description="No organization has published a template to the gallery yet. Publish one of your own templates to share it with every organization."
		/>
	);
}

/**
 * A small picture of the workspace this template makes: its name as the
 * window title and one tile per app it adds, in the order the template lists
 * them. Drawn from the listing itself, so it never shows a stale capture.
 */
export function GalleryPreview({ item }: { item: OsBlueprintGalleryItem }) {
	const more = item.gadgetCount - item.previewApps.length;
	return (
		<div
			className="blueprint-gallery-preview"
			role="group"
			aria-label={`Preview of a workspace made from ${item.name}`}
		>
			<span className="blueprint-gallery-preview-mark" aria-hidden="true">
				<BlueprintIcon size={16} />
			</span>
			<div className="blueprint-gallery-preview-window">
				<span className="blueprint-gallery-preview-title">{item.name}</span>
				{item.previewApps.length > 0 ? (
					<ul className="blueprint-gallery-preview-grid">
						{item.previewApps.map((app, index) => (
							// Index key: a template may not repeat an app name, but the
							// preview must not break on one that does.
							<li key={`${index}-${app.name}`} title={app.name}>
								<span aria-hidden="true">
									{app.name.trim().charAt(0).toUpperCase()}
								</span>
								<span>{app.name}</span>
							</li>
						))}
						{more > 0 ? (
							<li className="blueprint-gallery-preview-more">
								+{formatCount(more)} more
							</li>
						) : null}
					</ul>
				) : (
					<span className="blueprint-gallery-preview-empty">
						Starts empty. Add apps after you create it.
					</span>
				)}
			</div>
		</div>
	);
}

function GalleryCard({
	item,
	children,
}: {
	item: OsBlueprintGalleryItem;
	children?: ReactNode;
}) {
	useOsFormattingPreferences();
	return (
		<Surface render={<li />} className="blueprint-gallery-card overflow-hidden">
			<GalleryPreview item={item} />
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

// The gallery caps at 200 server-side; one honest page.

function galleryView(
	items: readonly OsBlueprintGalleryItem[],
	query: string,
	focusId: string | null,
): {
	featured: OsBlueprintGalleryItem[];
	visible: OsBlueprintGalleryItem[];
} {
	if (focusId) {
		return {
			featured: [],
			visible: items.filter((item) => item.id === focusId),
		};
	}
	const normalizedQuery = query.trim().toLocaleLowerCase();
	return {
		// The Featured strip is a browsing aid; a search shows matches only.
		featured: normalizedQuery ? [] : items.filter((item) => item.featured),
		visible: items.filter((item) =>
			[item.name, item.description ?? "", item.organizationName]
				.join(" ")
				.toLocaleLowerCase()
				.includes(normalizedQuery),
		),
	};
}

function GalleryInstallForm({ item }: { item: OsBlueprintGalleryItem }) {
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

function GalleryFeaturedToggle({ item }: { item: OsBlueprintGalleryItem }) {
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

export function GalleryExplore({
	focusId,
	onClearFocus,
}: {
	focusId: string | null;
	onClearFocus: () => void;
}) {
	useOsFormattingPreferences();
	const [query, setQuery] = useState("");
	const gallery = useQuery({
		...blueprintGalleryQueryOptions(BLUEPRINT_GALLERY_LIMIT),
		retry: false,
	});
	const { featured, visible: visibleItems } = galleryView(
		gallery.data?.items ?? [],
		query,
		focusId,
	);
	const operationalContext = useOsOperationalContext();
	// Featured is platform curation; the API enforces the same permission.
	const canFeature =
		operationalContext.data?.authority.permissions.includes("platform:admin") ??
		false;
	const renderCard = (item: OsBlueprintGalleryItem) => (
		<GalleryCard key={item.id} item={item}>
			<div className="grid gap-2">
				{canFeature && <GalleryFeaturedToggle item={item} />}
				<GalleryInstallForm item={item} />
			</div>
		</GalleryCard>
	);

	return (
		<PageSection aria-labelledby="blueprint-gallery-title">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id="blueprint-gallery-title">
						Published templates
					</SectionTitle>
					<SectionDescription>
						Workspace setups shared by your organization and trusted publishers.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			{focusId && gallery.data && (
				<Alert>
					<AlertTitle>
						{visibleItems.length > 0
							? "Pick a name to install this template"
							: "This template is no longer in the gallery"}
					</AlertTitle>
					<AlertDescription>
						<Button variant="outline" size="sm" onClick={onClearFocus}>
							Show all templates
						</Button>
					</AlertDescription>
				</Alert>
			)}
			{featured.length > 0 && (
				<section
					aria-labelledby="blueprint-featured-title"
					className="grid gap-2"
				>
					<SectionTitle id="blueprint-featured-title">Featured</SectionTitle>
					<ul className="m-0 grid list-none gap-4 p-0 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
						{featured.map(renderCard)}
					</ul>
				</section>
			)}
			{!focusId && (
				<PageToolbar aria-label="Template gallery controls" appearance="inline">
					<SearchInput
						aria-label="Search template gallery"
						containerClassName="w-full sm:w-64 sm:shrink-0"
						onChange={(event) => setQuery(event.target.value)}
						placeholder="Search templates"
						value={query}
					/>
					{gallery.data && (
						<Text
							role="label"
							tone="secondary"
							className="shrink-0"
							aria-live="polite"
						>
							{formatCount(visibleItems.length)} of{" "}
							{formatCount(gallery.data.items.length)} loaded templates
						</Text>
					)}
				</PageToolbar>
			)}
			<ListState
				query={gallery}
				label="the gallery"
				isEmpty={
					gallery.data?.items.length === 0 ||
					(!focusId && visibleItems.length === 0)
				}
				empty={
					gallery.data?.items.length === 0 ? (
						<GalleryEmpty />
					) : (
						<ListEmpty
							title="No matching templates"
							description={`No templates match “${query.trim()}”. Try another name, or clear the search.`}
						/>
					)
				}
			>
				{visibleItems.length > 0 && (
					<ul className="m-0 grid list-none gap-4 p-0 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
						{visibleItems.map(renderCard)}
					</ul>
				)}
			</ListState>
		</PageSection>
	);
}
