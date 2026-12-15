import { CapabilityNavigation } from "@/components/capability-navigation";
import { ListLayout, PageShell } from "@/components/kumo/page-shell";
import type { AppListItem } from "@tedix/api-contract/schemas/app";
import { AppWindow, MagnifyingGlass, Plugs } from "@phosphor-icons/react";
import { useState } from "react";
import { Banner, BannerAction } from "@/components/kumo/banner";
import { Button } from "@/components/kumo/button";
import { Link as KumoLink } from "@/components/kumo/link";
import {
	LayerCard,
	LayerCardPrimary,
	LayerCardSecondary,
} from "@/components/kumo/layer-card";
import { Tabs, TabsList, TabsTrigger } from "@/components/kumo/tabs";
import { SectionTitle } from "@/components/kumo/page";
import { SearchInput } from "@/components/kumo/search-input";
import { ListEmpty, ListState } from "@/components/list-state";
import { Text } from "@/components/kumo/text";
import {
	AppTechnicalDetailsDialog,
	type AppDetailsState,
} from "@/components/apps-page-details";
import {
	APP_FILTERS,
	APPS_VISIBLE_PAGE_SIZE,
	appConnectHref,
	filterInstalledApps,
	type AppFilter,
} from "@/components/apps-page-model";
import { AppsTable } from "@/components/apps-page-table";
import { useInstalledApps } from "@/hooks/use-installed-apps";
import { useOsFormattingPreferences, formatCount } from "@/lib/format";
import type { AppsSearch } from "@/lib/apps-search";

function AppsEmpty() {
	return (
		<ListEmpty
			icon={<AppWindow size={20} />}
			title="No apps yet"
			description="Browse the catalog to add an app for your organization."
			action={
				<Button
					render={<KumoLink variant="plain" href="/explore/apps" />}
					size="sm"
					variant="outline"
				>
					Browse apps
				</Button>
			}
		/>
	);
}

export function AppsPage({
	search,
	onSearchChange,
}: {
	search: AppsSearch;
	onSearchChange: (query: string) => void;
}) {
	useOsFormattingPreferences();
	const [visibleLimit, setVisibleLimit] = useState(APPS_VISIBLE_PAGE_SIZE);
	const [filter, setFilter] = useState<AppFilter>("all");
	const [details, setDetails] = useState<AppDetailsState | null>(null);

	const {
		apps,
		eligibility,
		installedApps,
		appRows,
		eligibilityByAppId,
		serviceChecks,
		checkService,
		gateway,
		includedCount,
	} = useInstalledApps();
	const setupRows = appRows.filter((row) => row.connectQuery != null);
	const setupApp = setupRows[0];
	const searchIds = new Set(
		filterInstalledApps(installedApps, search.q).map((app) => app.id),
	);
	const matchingRows = appRows
		.filter((row) => searchIds.has(row.app.id))
		.sort(
			(a, b) => Number(b.connectQuery != null) - Number(a.connectQuery != null),
		);
	const rowsByFilter = {
		all: matchingRows,
		setup: matchingRows.filter((row) => row.connectQuery != null),
		connected: matchingRows.filter((row) => row.connection.tone === "done"),
	};
	const filteredRows = rowsByFilter[filter];
	const displayedRows = filteredRows.slice(0, visibleLimit);
	const detailRow = appRows.find((row) => row.app.id === details?.appId);
	const changeFilter = (value: AppFilter) => {
		setVisibleLimit(APPS_VISIBLE_PAGE_SIZE);
		setFilter(value);
	};
	const changeSearch = (query: string) => {
		setVisibleLimit(APPS_VISIBLE_PAGE_SIZE);
		onSearchChange(query);
	};

	return (
		<PageShell
			className="max-sm:gap-5"
			divided
			above={<CapabilityNavigation active="installed" />}
			title="Installed apps"
			description="Connect accounts and manage the tools your organization uses."
			actions={
				<Button
					role="link"
					render={<KumoLink variant="plain" href="/explore/apps" />}
				>
					Browse apps
				</Button>
			}
		>
			{setupApp && setupApp.connectQuery != null && (
				<Banner
					variant="alert"
					icon={<Plugs aria-hidden />}
					title={`${setupApp.app.name} needs setup`}
					description={
						setupRows.length > 1
							? `${formatCount(setupRows.length)} apps need an account connection.`
							: "Connect an account to finish setup."
					}
					action={
						<BannerAction
							variant="secondary"
							href={appConnectHref(setupApp.connectQuery)}
						>
							Connect
						</BannerAction>
					}
				/>
			)}

			<div
				className={
					gateway
						? "grid min-w-0 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_16rem]"
						: "min-w-0"
				}
			>
				<ListLayout
					toolbar={
						apps.data &&
						installedApps.length > 0 && (
							<>
								<Tabs
									value={filter}
									onValueChange={(value) => changeFilter(value as AppFilter)}
								>
									<TabsList aria-label="Filter installed apps" variant="filter">
										{APP_FILTERS.map(({ value, label }) => (
											<TabsTrigger key={value} value={value} className="group">
												<span className="flex items-center gap-1.5">
													{label}
													<span className="tabular-nums text-kumo-inactive group-aria-selected:text-kumo-subtle">
														{formatCount(rowsByFilter[value].length)}
													</span>
												</span>
											</TabsTrigger>
										))}
									</TabsList>
								</Tabs>
								<SearchInput
									containerClassName="w-full lg:w-64 lg:shrink-0"
									aria-label="Search installed apps"
									placeholder="Search apps"
									value={search.q}
									onChange={(event) => changeSearch(event.target.value)}
									trailing={
										apps.hasNextPage ? undefined : (
											<span
												aria-label={`${filteredRows.length} results`}
												className="whitespace-nowrap tabular-nums text-kumo-subtle type-tedix-label"
											>
												{formatCount(filteredRows.length)}{" "}
												{filteredRows.length === 1 ? "result" : "results"}
											</span>
										)
									}
								/>
							</>
						)
					}
				>
					<ListState
						query={
							apps.isFetchNextPageError
								? { ...apps, refetch: apps.fetchNextPage }
								: apps
						}
						label={apps.isFetchNextPageError ? "some apps" : "apps"}
						isEmpty={!apps.hasNextPage && filteredRows.length === 0}
						empty={
							installedApps.length === 0 ? (
								<AppsEmpty />
							) : (
								<ListEmpty
									icon={<MagnifyingGlass size={20} />}
									title={
										filter === "all"
											? "No installed apps match this search"
											: "No apps match this filter"
									}
									description={
										filter === "all"
											? "Try another name, or clear the search."
											: "Choose another filter, or show all apps."
									}
									action={
										<span className="flex flex-wrap justify-center gap-2">
											{search.q && (
												<Button
													variant="secondary"
													onClick={() => changeSearch("")}
												>
													Clear search
												</Button>
											)}
											{filter !== "all" && (
												<Button
													variant="secondary"
													onClick={() => changeFilter("all")}
												>
													Show all apps
												</Button>
											)}
										</span>
									}
								/>
							)
						}
					>
						{apps.hasNextPage && !apps.isFetchNextPageError && (
							<Text as="p" role="label" tone="secondary" className="m-0">
								Loading more apps…
							</Text>
						)}
						{filteredRows.length > 0 && (
							<>
								<AppsTable
									rows={displayedRows}
									eligibilityByAppId={eligibilityByAppId}
									onDetails={(app: AppListItem, check, trigger) => {
										setDetails({ appId: app.id, open: true, trigger });
										if (check && serviceChecks[app.id]?.status !== "checking") {
											void checkService(app);
										}
									}}
								/>
								{filteredRows.length > APPS_VISIBLE_PAGE_SIZE ? (
									<div
										aria-live="polite"
										className="flex flex-col items-center justify-between gap-2 sm:flex-row"
									>
										<Text as="p" role="label" tone="secondary">
											Showing {displayedRows.length} of {filteredRows.length}{" "}
											installed apps
										</Text>
										{displayedRows.length < filteredRows.length ? (
											<Button
												className="w-full sm:w-auto"
												onClick={() =>
													setVisibleLimit((limit) =>
														Math.min(
															limit + APPS_VISIBLE_PAGE_SIZE,
															filteredRows.length,
														),
													)
												}
												variant="outline"
											>
												Show more
											</Button>
										) : null}
									</div>
								) : null}
							</>
						)}
					</ListState>
					{eligibility.isError && installedApps.length > 0 && (
						<Text role="body" tone="secondary" className="m-0">
							App permissions could not be checked. The apps are shown without
							permission details.
						</Text>
					)}
				</ListLayout>
				{gateway && (
					<LayerCard render={<aside aria-label="MCP gateway" />}>
						<LayerCardPrimary className="grid gap-1">
							<Text as="p" role="label" tone="secondary" className="m-0">
								MCP gateway
							</Text>
							<SectionTitle className="wrap-anywhere">
								{gateway.name}
							</SectionTitle>
							<Text as="p" role="body" tone="secondary" className="m-0">
								{formatCount(includedCount)}{" "}
								{includedCount === 1 ? "app" : "apps"} included
							</Text>
						</LayerCardPrimary>
						<LayerCardSecondary>
							<KumoLink href={`/apps/${gateway.id}`}>Gateway details</KumoLink>
						</LayerCardSecondary>
					</LayerCard>
				)}
			</div>
			<AppTechnicalDetailsDialog
				details={details}
				app={detailRow?.app}
				eligibility={detailRow && eligibilityByAppId[detailRow.app.id]}
				gateway={detailRow?.gateway}
				service={detailRow?.service}
				check={detailRow?.check}
				onOpenChange={(open) => {
					setDetails((current) => current && { ...current, open });
				}}
				onCheck={(app) => void checkService(app)}
			/>
		</PageShell>
	);
}
