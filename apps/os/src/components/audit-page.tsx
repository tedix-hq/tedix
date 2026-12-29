import { ArrowClockwise } from "@phosphor-icons/react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { getOsSurface } from "@/lib/os-surfaces";
import { useMemo, useState, useContext } from "react";
import { Text } from "@/components/kumo/text";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Collection } from "@/components/kumo/page";
import { ListLayout, PageShell } from "@/components/kumo/page-shell";
import { KumoTabs } from "@/components/kumo/tabs";
import { ListState } from "@/components/list-state";
import { SectionEyebrow } from "@/components/section-eyebrow";
import {
	type AuditEvent,
	auditEventLabel,
	auditActorOptions,
	auditResourceLabel,
	resourceTypeFacets,
} from "@/components/audit-labels";
import {
	AuditEmpty,
	AuditEventDetails,
	AuditEventRow,
	AuditEventTable,
} from "@/components/audit-event-table";
import { AuditFilters } from "@/components/audit-filters";
import { AuditExportButton } from "@/components/audit-export";
import {
	AUDIT_ALL_RESOURCES,
	AUDIT_DEFAULT_FILTERS,
	AUDIT_PAGE_SIZE,
	type AuditSearch,
	auditSearchInput,
	hasAuditFilters,
	isDefaultAuditSearch,
} from "@/lib/audit-search";
import { useOsFormattingPreferences, formatCount } from "@/lib/format";
import { auditSearchQueryOptions } from "@/lib/query-options/admin";
import { absoluteTime } from "@/lib/time";
import { WorkActorDirectoryContext } from "@/components/work-actor-avatar";
import { useTediNames } from "@/lib/use-tedi-names";

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export function AuditPage({
	search,
	onSearchChange,
}: {
	/** Validated URL state from the route — never component state. */
	search: AuditSearch;
	onSearchChange: (next: Partial<AuditSearch>) => void;
}) {
	useOsFormattingPreferences();
	const surface = getOsSurface("audit");
	const facet = search.resourceType;
	const defaultView = isDefaultAuditSearch(search);
	const [inspectedEvent, setInspectedEvent] = useState<AuditEvent | null>(null);

	// The unfiltered newest-first page is both the default view and the source
	// of the facet values (resourceType is an open string in the contract).
	const events = useQuery(auditSearchQueryOptions({ limit: AUDIT_PAGE_SIZE }));

	// Filtering and paging are server-side (contract filters + cursor), so a
	// narrowed view surfaces events beyond the first unfiltered page. The
	// input-derived key keeps every filter/page combination a distinct cache
	// entry; keepPreviousData holds the current rows while the next page loads.
	const filteredEvents = useQuery({
		...auditSearchQueryOptions(auditSearchInput(search)),
		enabled: !defaultView,
		placeholderData: keepPreviousData,
		staleTime: 15_000,
	});

	const activeQuery = defaultView ? events : filteredEvents;
	const tediNames = useTediNames();
	const directory = useContext(WorkActorDirectoryContext);
	const actorOptions = useMemo(
		() =>
			auditActorOptions(
				[...(events.data?.data ?? []), ...(filteredEvents.data?.data ?? [])],
				tediNames,
				directory,
			),
		[events.data, filteredEvents.data, tediNames, directory],
	);

	const facets = useMemo(
		() => resourceTypeFacets(events.data?.data ?? []),
		[events.data],
	);
	// Keep the selected facet addressable even if a base refetch drops it from
	// the top-N (or it was typed into the escape hatch) — a Tabs value must
	// always have its trigger.
	const facetTabs =
		facet === AUDIT_ALL_RESOURCES || facets.includes(facet)
			? facets
			: [...facets, facet];
	const filtered = hasAuditFilters(search);

	return (
		<PageShell
			title={surface.label}
			description={surface.description}
			actions={
				<>
					<Button
						variant="outline"
						disabled={activeQuery.isFetching}
						icon={<ArrowClockwise size={14} />}
						loading={activeQuery.isFetching}
						onClick={() => void activeQuery.refetch()}
					>
						Refresh
					</Button>
					<AuditExportButton search={search} />
				</>
			}
		>
			<ListLayout>
				<SectionEyebrow
					variant="console"
					title="Events"
					count={activeQuery.data?.pagination.total ?? undefined}
					// The facet filter composes into the heading row, mirroring the
					// Activity status tabs. It only appears once there is something
					// to narrow by.
					actions={
						facets.length > 1 ? (
							<KumoTabs
								aria-label="Resource type"
								value={facet}
								onValueChange={(value) =>
									onSearchChange({
										resourceType: value as string,
										page: 1,
										cursors: [],
									})
								}
								className="shrink-0"
								tabs={[
									{ value: AUDIT_ALL_RESOURCES, label: "All" },
									...facetTabs.map((type) => ({
										value: type,
										label: auditResourceLabel(type),
									})),
								]}
							/>
						) : undefined
					}
				/>
				<AuditFilters
					// Re-key on the applied values so a back/forward navigation
					// reseeds the drafts from the URL instead of showing stale text.
					key={[
						search.action,
						search.resourceType,
						search.actorId,
						search.from,
						search.to,
					].join("\u0000")}
					applied={search}
					actorOptions={actorOptions}
					onApply={(filters) =>
						onSearchChange({ ...filters, page: 1, cursors: [] })
					}
					onClear={() =>
						onSearchChange({ ...AUDIT_DEFAULT_FILTERS, page: 1, cursors: [] })
					}
				/>
				<ListState
					query={activeQuery}
					label="audit events"
					isEmpty={activeQuery.data?.data.length === 0 && search.page <= 1}
					empty={<AuditEmpty filtered={filtered} />}
				>
					{() => {
						const data = activeQuery.data;
						return data ? (
							<>
								{data.data.length === 0 ? (
									<AuditEmpty filtered={filtered} />
								) : null}
								<div aria-busy={activeQuery.isFetching || undefined}>
									<AuditEventTable
										events={data.data}
										tediNames={tediNames}
										onInspect={setInspectedEvent}
									/>
									<Collection aria-label="Audit events" className="lg:hidden">
										{data.data.map((event) => (
											<AuditEventRow
												key={event.id}
												event={event}
												events={data.data}
												tediNames={tediNames}
												onInspect={setInspectedEvent}
											/>
										))}
									</Collection>
								</div>
								{(search.page > 1 || data.pagination.hasMore) && (
									<nav
										aria-label="Audit pages"
										className="flex items-center justify-between gap-3 border-kumo-hairline border-t pt-3"
									>
										<Text role="caption">
											{data.pagination.total === null
												? "Total not counted"
												: `${formatCount(data.pagination.total)} events`}{" "}
											· Page {formatCount(search.page)}
										</Text>
										<div className="flex gap-2">
											<Button
												variant="outline"
												disabled={search.page <= 1 || activeQuery.isFetching}
												onClick={() =>
													onSearchChange({
														page: search.page - 1,
														cursors: search.cursors?.slice(0, -1) ?? [],
													})
												}
											>
												Previous
											</Button>
											<Button
												variant="outline"
												disabled={
													!data.pagination.nextCursor || activeQuery.isFetching
												}
												onClick={() => {
													const cursor = data.pagination.nextCursor;
													if (cursor)
														onSearchChange({
															page: search.page + 1,
															cursors: [...(search.cursors ?? []), cursor],
														});
												}}
											>
												Next
											</Button>
										</div>
									</nav>
								)}
							</>
						) : null;
					}}
				</ListState>
			</ListLayout>
			<Dialog
				open={inspectedEvent !== null}
				onOpenChange={(open) => {
					if (!open) setInspectedEvent(null);
				}}
			>
				{inspectedEvent && (
					<DialogContent size="lg">
						<DialogHeader>
							<DialogTitle>Audit event</DialogTitle>
							<DialogDescription>
								{auditEventLabel(inspectedEvent)} ·{" "}
								<time dateTime={inspectedEvent.timestamp}>
									{absoluteTime(inspectedEvent.timestamp)}
								</time>
							</DialogDescription>
						</DialogHeader>
						<AuditEventDetails event={inspectedEvent} tediNames={tediNames} />
					</DialogContent>
				)}
			</Dialog>
		</PageShell>
	);
}
