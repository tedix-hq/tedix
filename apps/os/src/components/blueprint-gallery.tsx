import type { OsBlueprintGalleryItem } from "@tedix/api-contract/schemas/os-blueprint-gallery";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	PageSection,
	PageToolbar,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { SearchInput } from "@/components/kumo/search-input";
import { Text } from "@/components/kumo/text";
import { ListEmpty, ListState } from "@/components/list-state";
import {
	BLUEPRINT_GALLERY_LIMIT,
	blueprintGalleryQueryOptions,
} from "@/lib/query-options/workspaces";
import { useOsFormattingPreferences, formatCount } from "@/lib/format";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { SURFACE_ICONS } from "@/lib/surface-icons";
import {
	GalleryCard,
	GalleryFeaturedToggle,
	GalleryInstallForm,
} from "./blueprint-gallery-card";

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
		<GalleryCard
			key={item.id}
			item={item}
			preview={<GalleryPreview item={item} />}
		>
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
							? "Use this template"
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
							{visibleItems.length < gallery.data.items.length &&
								`${formatCount(visibleItems.length)} of `}
							{formatCount(gallery.data.items.length)}{" "}
							{gallery.data.items.length === 1 ? "template" : "templates"}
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
