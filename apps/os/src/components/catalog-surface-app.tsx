import { useQueries } from "@tanstack/react-query";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type {
	CatalogAction,
	CatalogDynamicValue,
	CatalogSurfaceConfig,
} from "@tedix/api-contract/schemas/os-catalog-surface";
import { OsWorkspaceResourceSlotSchema } from "@tedix/api-contract/schemas/os-workspace-resources";
import {
	filterRowsByDateWindow,
	resolveCatalogValue,
} from "@tedix/api-contract/utils/catalog-sheet-query";
import {
	type ProjectedSheetRow,
	projectWorkbookSheetTable,
} from "@tedix/api-contract/utils/catalog-sheet-rows";
import {
	readStatePath,
	writeStatePath,
} from "@tedix/api-contract/utils/catalog-surface";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { useCallback, useMemo, useState, type ReactNode } from "react";
import {
	CatalogDataTable,
	openSafeExternalUrl,
} from "@/components/catalog-data-table";
import { CatalogSvgChart } from "@/components/catalog-chart";
import {
	CatalogDateRangeFilter,
	type CatalogDateFilterState,
} from "@/components/catalog-date-range";
import { CatalogTsxExport } from "@/components/catalog-export";
import { AppRuntimeFrame } from "@/components/app-runtime-frame";
import { AppThemeButton } from "@/components/app-theme-button";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	LoadError,
} from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Card,
	CardAction,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import { Empty } from "@/components/kumo/empty";
import { MetricGrid, MetricItem } from "@/components/kumo/metric-grid";
import { SearchInput } from "@/components/kumo/search-input";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Separator } from "@/components/kumo/separator";
import {
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@/components/kumo/tabs";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
import { buildAppRuntimeDocument } from "@/lib/build-app-runtime-document";
import { outputIdForSlot } from "@/lib/app-runtime-slots";
import { workspaceResourcesQueryOptions } from "@/lib/query-options/workspaces";
import { formatCount } from "@/lib/format";
import { isNotFoundError, orpcErrorCode } from "@/lib/orpc-error";
import {
	type OsThemeMode,
	useOsTheme,
	useWorkspaceGadgetTheme,
} from "@/lib/theme";
import { cn } from "@/lib/utils";
import { offerWorkspaceChatDraft } from "@/lib/workspace-chat-draft-handoff";
import { osQuery } from "@/lib/os-query-options";
import {
	useWorkspaceEventStream,
	useWorkspaceEventStreamOpen,
	workspacePollMs,
} from "@/lib/workspace-event-stream";

/** The most slots one resource list request may name. */
const SLOTS_PER_READ = 50;

const DEFAULT_DATE_PRESETS = [
	{ value: "all", label: "All" },
	{ value: "7d", label: "7d" },
	{ value: "30d", label: "30d" },
	{ value: "90d", label: "90d" },
] as const;

function sheetQuery(value: CatalogDynamicValue | undefined) {
	return isRecord(value) && "$sheet" in value && isRecord(value.$sheet)
		? value.$sheet
		: undefined;
}

function reconnectMessage(columns: string[]) {
	const names = [...new Set(columns)].map((name) => `“${name}”`);
	if (!names.length) return;
	return `Reconnect ${names.join(", ")}. Restore ${names.length === 1 ? "this header" : "these headers"} in the source sheet, then reload the dashboard.`;
}

function CatalogColumnAlert({
	label,
	message,
}: {
	label: string;
	message: string;
}) {
	return (
		<Alert variant="warning">
			<AlertTitle>{label}</AlertTitle>
			<AlertDescription>{message}</AlertDescription>
		</Alert>
	);
}

export function CatalogSurfaceApp({
	config,
	workspaceId,
	colorMode,
	sampleRows,
	shared = false,
	savedSheetRevisions,
}: {
	config: CatalogSurfaceConfig;
	workspaceId?: string;
	shared?: boolean;
	/** Exact sheet revisions by slot for a saved share, including an empty snapshot. */
	savedSheetRevisions?: Readonly<Record<string, string>>;
	/**
	 * Rows per data source to draw instead of reading the workspace's sheets:
	 * a gallery preview of a surface nobody has added yet.
	 */
	sampleRows?: Readonly<Record<string, readonly ProjectedSheetRow[]>>;
	/**
	 * Light or dark preview chosen by a host that shows its own toggle. When
	 * absent, the surface header shows the workspace's app Light/Dark toggle.
	 */
	colorMode?: OsThemeMode;
}) {
	const shellMode = useOsTheme().mode;
	const workspaceTheme = useWorkspaceGadgetTheme(workspaceId ?? "");
	const [localMode, setLocalMode] = useState<OsThemeMode | null>(null);
	const mode =
		colorMode ?? (workspaceId ? workspaceTheme.mode : (localMode ?? shellMode));
	// Restate the theme only when the preview differs from the Tedix OS shell,
	// so the organization's palette still applies in the matching mode.
	const scopedMode = mode === shellMode ? undefined : mode;
	const [surfaceRoot, setSurfaceRoot] = useState<HTMLElement | null>(null);
	const [state, setState] = useState<Record<string, JsonValue>>(
		() => config.state ?? {},
	);
	const sourceEntries = useMemo(
		() => Object.entries(config.dataSources ?? {}),
		[config.dataSources],
	);
	const followSheets = Boolean(
		workspaceId && sourceEntries.length && !sampleRows && !savedSheetRevisions,
	);
	const workspaceStreamOpen = useWorkspaceEventStreamOpen();
	const shareStreamOpen = useWorkspaceEventStream(
		shared && followSheets ? (workspaceId ?? null) : null,
	);
	const refreshInterval = followSheets
		? workspacePollMs(workspaceStreamOpen || shareStreamOpen, 5_000)
		: false;
	// Ask only for the slots the sources name, so the workspace's size does not
	// matter. A name no resource can carry would fail the whole request.
	const slotReads = useMemo(() => {
		const slots = [
			...new Set(
				sourceEntries
					.map(([, source]) => source.slot)
					.filter(
						(slot) => OsWorkspaceResourceSlotSchema.safeParse(slot).success,
					),
			),
		];
		return Array.from(
			{ length: Math.ceil(slots.length / SLOTS_PER_READ) },
			(_, page) =>
				slots.slice(page * SLOTS_PER_READ, (page + 1) * SLOTS_PER_READ),
		);
	}, [sourceEntries]);
	const resourceQueries = useQueries({
		queries: slotReads.map((slots) => ({
			...workspaceResourcesQueryOptions(workspaceId ?? "", slots),
			enabled: Boolean(workspaceId && !sampleRows),
			refetchInterval: refreshInterval,
		})),
	});
	const resources = resourceQueries.flatMap((query) => query.data?.items ?? []);
	const resolvedOutputIds = sourceEntries.map(([sourceKey, source]) => ({
		sourceKey,
		source,
		outputId: workspaceId ? outputIdForSlot(resources, source.slot) : null,
	}));
	const outputQueries = useQueries({
		queries: (sampleRows ? [] : resolvedOutputIds).map(
			({ outputId, source }) => {
				if (savedSheetRevisions) {
					const revisionId = savedSheetRevisions[source.slot];
					return osQuery.osWorkspaces.outputs.history.queryOptions({
						input: { outputId: outputId ?? "", revisionId },
						enabled: Boolean(outputId && typeof revisionId === "string"),
						select: ({ revisions }) => revisions[0]?.content ?? null,
					});
				}
				return osQuery.osWorkspaces.outputs.get.queryOptions({
					input: { outputId: outputId ?? "" },
					enabled: Boolean(outputId),
					refetchInterval: refreshInterval,
					select: ({ output, currentRevision }) =>
						output.status === "active" ? currentRevision.content : null,
				});
			},
		),
	});
	const activeReads = [...resourceQueries, ...outputQueries].filter(
		(query) => query.isEnabled,
	);
	const failedRead = activeReads.find(
		(query) =>
			query.isError &&
			(resourceQueries.some((read) => read === query) ||
				(!isNotFoundError(query.error) &&
					orpcErrorCode(query.error) !== "FORBIDDEN")),
	);
	const isLoading = activeReads.some((query) => query.isPending);
	const { sheetsBySource, columnsBySource } = useMemo(() => {
		const rows: Record<string, readonly ProjectedSheetRow[]> =
			Object.create(null);
		const columns: Record<string, ReadonlySet<string>> = Object.create(null);
		if (sampleRows)
			return { sheetsBySource: sampleRows, columnsBySource: columns };
		resolvedOutputIds.forEach(({ sourceKey, source }, idx) => {
			const query = outputQueries[idx];
			const content = query?.isEnabled && query.isSuccess ? query.data : null;
			if (content?.kind === "sheet") {
				const table = projectWorkbookSheetTable(content, source.sheetTitle);
				rows[sourceKey] = table.rows;
				columns[sourceKey] = new Set(table.columns);
			}
		});
		return { sheetsBySource: rows, columnsBySource: columns };
	}, [resolvedOutputIds, outputQueries, sampleRows]);
	const missingSheet =
		shared &&
		sourceEntries.some(([key]) => !Object.hasOwn(sheetsBySource, key));

	const missingColumns = (
		value: CatalogDynamicValue | undefined,
		tableColumns: string[] = [],
	) => {
		const query = sheetQuery(value);
		if (typeof query?.source !== "string") return [];
		const columns = columnsBySource[query.source];
		if (!columns) return [];
		const dateColumn = config.dataSources?.[query.source]?.dateColumn;
		const required: unknown[] = [...tableColumns];
		if (query.dateFilterPath) required.push(dateColumn);
		if (query.op === "groupBy") required.push(query.groupBy, query.column);
		if (query.op === "series") {
			required.push(query.groupBy ?? dateColumn);
			if (query.column !== "__categories__") required.push(query.column);
		}
		if (query.op === "sum" || query.op === "avg" || query.op === "latest")
			required.push(query.column);
		return required.filter(
			(column): column is string =>
				typeof column === "string" && !columns.has(column),
		);
	};

	const resolve = useCallback(
		(val: Parameters<typeof resolveCatalogValue>[0]) =>
			resolveCatalogValue(val, state, config.dataSources ?? {}, sheetsBySource),
		[state, config.dataSources, sheetsBySource],
	);

	const runAction = useCallback(
		(action: CatalogAction) => {
			if (action.kind === "setState") {
				setState((prev) => writeStatePath(prev, action.path, action.value));
			} else if (action.kind === "openLink") {
				openSafeExternalUrl(action.url);
			} else if (action.kind === "askAgent" && workspaceId) {
				offerWorkspaceChatDraft(workspaceId, action.prompt);
			} else if (action.kind === "refresh") {
				for (const query of activeReads) {
					void query.refetch({ cancelRefetch: false });
				}
			}
		},
		[workspaceId, activeReads],
	);

	const renderElement = (id: string, depth = 0): ReactNode => {
		if (depth > 16) return null;
		const el = config.elements[id];
		if (!el) return null;

		switch (el.type) {
			case "Stack": {
				const gapClass =
					el.gap === "sm" ? "gap-2" : el.gap === "lg" ? "gap-6" : "gap-4";
				const alignClass =
					el.align === "center"
						? "items-center"
						: el.align === "end"
							? "items-end"
							: el.align === "between"
								? "items-center justify-between"
								: "";
				return (
					<div
						key={id}
						className={cn(
							"flex min-w-0",
							el.direction === "horizontal" ? "flex-row flex-wrap" : "flex-col",
							gapClass,
							alignClass,
						)}
					>
						{el.children.map((childId) => renderElement(childId, depth + 1))}
					</div>
				);
			}
			case "Grid": {
				const cols = el.columns ?? 3;
				const colClass =
					cols === 2
						? "grid-cols-1 md:grid-cols-2"
						: cols === 4
							? "grid-cols-1 sm:grid-cols-2 lg:grid-cols-4"
							: "grid-cols-1 md:grid-cols-3";
				return (
					<div key={id} className={cn("grid min-w-0 gap-4", colClass)}>
						{el.children.map((childId) => renderElement(childId, depth + 1))}
					</div>
				);
			}
			case "Card": {
				const hasHeader = Boolean(
					el.title || el.description || el.actions?.length,
				);
				return (
					<Card key={id} tone={el.tone ?? "base"}>
						{hasHeader ? (
							<CardHeader>
								{el.title ? <CardTitle>{el.title}</CardTitle> : null}
								{el.description ? (
									<CardDescription>{el.description}</CardDescription>
								) : null}
								{el.actions?.length ? (
									<CardAction>
										{el.actions.map((actId) => renderElement(actId, depth + 1))}
									</CardAction>
								) : null}
							</CardHeader>
						) : null}
						<CardContent className="flex flex-col gap-4">
							{el.children.map((childId) => renderElement(childId, depth + 1))}
						</CardContent>
					</Card>
				);
			}
			case "Tabs": {
				const defaultTab = el.defaultValue ?? el.tabs[0]?.value ?? "";
				const currentTab = el.statePath
					? String(readStatePath(state, el.statePath) ?? defaultTab)
					: undefined;
				return (
					<Tabs
						key={id}
						defaultValue={defaultTab}
						value={currentTab}
						onValueChange={(next) => {
							if (el.statePath) {
								setState((prev) =>
									writeStatePath(prev, el.statePath!, String(next)),
								);
							}
						}}
					>
						<TabsList
							aria-label={el.label}
							variant={el.variant === "underline" ? "line" : "filter"}
						>
							{el.tabs.map((tab) => (
								<TabsTrigger key={tab.value} value={tab.value}>
									{tab.label}
								</TabsTrigger>
							))}
						</TabsList>
						{el.tabs.map((tab) => (
							<TabsContent key={tab.value} value={tab.value} className="pt-2">
								{renderElement(tab.child, depth + 1)}
							</TabsContent>
						))}
					</Tabs>
				);
			}
			case "Separator":
				return <Separator key={id} />;
			case "DateRangeFilter": {
				const raw = readStatePath(state, el.statePath);
				const current: CatalogDateFilterState = isRecord(raw)
					? (raw as CatalogDateFilterState)
					: { preset: typeof raw === "string" ? raw : "all" };
				return (
					<CatalogDateRangeFilter
						key={id}
						label={el.label}
						presets={el.presets ?? DEFAULT_DATE_PRESETS}
						value={current}
						allowCustomRange={el.allowCustomRange}
						container={scopedMode ? surfaceRoot : undefined}
						onChange={(next) =>
							setState((prev) =>
								writeStatePath(
									prev,
									el.statePath,
									Object.fromEntries(
										Object.entries(next).filter(([, v]) => v !== undefined),
									) as Record<string, string>,
								),
							)
						}
					/>
				);
			}
			case "SegmentedControl": {
				const current = String(
					readStatePath(state, el.statePath) ?? el.options[0]?.value ?? "",
				);
				return (
					<SegmentedControl
						key={id}
						ariaLabel={el.label}
						value={current}
						options={el.options}
						onValueChange={(next) =>
							setState((prev) => writeStatePath(prev, el.statePath, next))
						}
					/>
				);
			}
			case "Select": {
				const current = String(
					readStatePath(state, el.statePath) ?? el.options[0]?.value ?? "",
				);
				return (
					<Select
						key={id}
						value={current}
						onValueChange={(next) => {
							if (typeof next === "string") {
								setState((prev) => writeStatePath(prev, el.statePath, next));
							}
						}}
					>
						<SelectTrigger aria-label={el.label} className="w-48">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{el.options.map((opt) => (
								<SelectItem key={opt.value} value={opt.value}>
									{opt.label}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				);
			}
			case "SearchInput": {
				const current = String(readStatePath(state, el.statePath) ?? "");
				return (
					<SearchInput
						key={id}
						aria-label={el.placeholder ?? "Search"}
						placeholder={el.placeholder ?? "Search…"}
						value={current}
						onChange={(ev) =>
							setState((prev) =>
								writeStatePath(prev, el.statePath, ev.currentTarget.value),
							)
						}
						containerClassName="max-w-xs"
					/>
				);
			}
			case "Button":
				return (
					<Button
						key={id}
						variant={
							el.variant === "primary" ? "default" : (el.variant ?? "secondary")
						}
						size="sm"
						onClick={() => runAction(el.action)}
					>
						{el.label}
					</Button>
				);
			case "MetricGrid": {
				const cols = (el.columns ??
					Math.min(4, Math.max(2, el.metrics.length))) as 2 | 3 | 4;
				return (
					<MetricGrid key={id} appearance="bounded" columns={cols}>
						{el.metrics.map((metric, mIdx) => {
							const key = `${metric.label}-${mIdx}`;
							const sheet = sheetQuery(metric.value);
							const source =
								typeof sheet?.source === "string" ? sheet.source : undefined;
							const rows =
								source !== undefined && Object.hasOwn(sheetsBySource, source)
									? sheetsBySource[source]
									: undefined;
							const reconnect = reconnectMessage(
								[metric.value, metric.description, metric.badge].flatMap(
									(value) => missingColumns(value),
								),
							);
							if (reconnect || (source !== undefined && !rows)) {
								return (
									<MetricItem
										key={key}
										label={metric.label}
										value="Data unavailable"
										description={
											reconnect ??
											"Ask a workspace owner to check this metric’s data source, then reload the dashboard."
										}
									/>
								);
							}
							const dateColumn =
								source === undefined
									? undefined
									: config.dataSources?.[source]?.dateColumn;
							const emptyRange =
								rows &&
								dateColumn &&
								typeof sheet?.dateFilterPath === "string" &&
								filterRowsByDateWindow(
									rows,
									dateColumn,
									readStatePath(state, sheet.dateFilterPath),
								).length === 0;
							const val = resolve(metric.value);
							const desc = emptyRange
								? "No data in this time range."
								: resolve(metric.description);
							const badgeText =
								metric.badge !== undefined ? resolve(metric.badge) : undefined;
							const formatted =
								typeof val === "number" ? formatCount(val) : String(val ?? "–");
							return (
								<MetricItem
									key={key}
									emphasis="metric"
									label={
										badgeText ? (
											<span className="flex items-center justify-between gap-2">
												<span>{metric.label}</span>
												<Badge variant={metric.badgeVariant ?? "secondary"}>
													{String(badgeText)}
												</Badge>
											</span>
										) : (
											metric.label
										)
									}
									value={formatted}
									description={desc != null ? String(desc) : undefined}
								/>
							);
						})}
					</MetricGrid>
				);
			}
			case "Chart": {
				const reconnect = reconnectMessage([
					...missingColumns(el.categories),
					...el.series.flatMap(({ values }) => missingColumns(values)),
				]);
				if (reconnect)
					return (
						<CatalogColumnAlert key={id} label={el.label} message={reconnect} />
					);
				const rawCats = resolve(el.categories);
				const categories = Array.isArray(rawCats)
					? rawCats.map((c) => String(c ?? ""))
					: [];
				const series = el.series.map((s) => {
					const rawVals = resolve(s.values);
					const values = Array.isArray(rawVals)
						? rawVals.map((v) => (typeof v === "number" ? v : Number(v) || 0))
						: [];
					return {
						name: s.name,
						type: s.type,
						tone: s.tone,
						values,
					};
				});
				return (
					<CatalogSvgChart
						key={id}
						label={el.label}
						chartType={el.chartType}
						height={el.height}
						categories={categories}
						series={series}
					/>
				);
			}
			case "HorizontalBars": {
				const reconnect = reconnectMessage(missingColumns(el.items));
				if (reconnect)
					return (
						<CatalogColumnAlert key={id} label={el.label} message={reconnect} />
					);
				const rawItems = resolve(el.items);
				const entries: Array<[string, number]> = Array.isArray(rawItems)
					? rawItems.flatMap((entry) => {
							if (Array.isArray(entry) && entry.length >= 2) {
								return [[String(entry[0] ?? ""), Number(entry[1]) || 0]];
							}
							if (isRecord(entry)) {
								return [
									[
										String(entry.label ?? entry.name ?? ""),
										Number(entry.value ?? entry.count) || 0,
									],
								];
							}
							return [];
						})
					: [];
				if (!entries.length) {
					return <Empty key={id} appearance="quiet" title="No data" />;
				}
				const max = Math.max(1, ...entries.map(([, n]) => n));
				return (
					<div
						key={id}
						role="group"
						aria-label={el.label}
						className="grid gap-2"
					>
						{entries.map(([name, n]) => (
							<div
								key={name}
								className="grid grid-cols-[minmax(6rem,36%)_1fr_auto] items-center gap-3"
							>
								<Text as="span" role="label" className="truncate">
									{name}
								</Text>
								<span className="block h-2.5 overflow-hidden rounded-xs bg-kumo-fill">
									<span
										className="block h-full rounded-xs bg-kumo-brand"
										style={{ width: `${Math.max(2, (n / max) * 100)}%` }}
									/>
								</span>
								<Text
									as="span"
									role="label"
									tone="secondary"
									className="tabular-nums"
								>
									{formatCount(n)}
								</Text>
							</div>
						))}
					</div>
				);
			}
			case "DataTable": {
				const reconnect = reconnectMessage(
					missingColumns(
						el.data,
						el.columns.map(({ key }) => key),
					),
				);
				if (reconnect)
					return (
						<CatalogColumnAlert
							key={id}
							label={el.caption}
							message={reconnect}
						/>
					);
				const rawRows = resolve(el.data);
				const rows = Array.isArray(rawRows)
					? rawRows.filter((r): r is Record<string, unknown> => isRecord(r))
					: [];
				return <CatalogDataTable key={id} element={el} rows={rows} />;
			}
			case "Text": {
				const reconnect = reconnectMessage(missingColumns(el.text));
				if (reconnect) return <Text key={id}>{reconnect}</Text>;
				const textVal = resolve(el.text);
				const role = el.variant ?? "body";
				return (
					<Text
						key={id}
						as={role === "title" ? "h1" : role === "section" ? "h2" : "p"}
						role={role}
						weight={
							role === "title" || role === "section" ? "semibold" : "normal"
						}
					>
						{String(textVal ?? "")}
					</Text>
				);
			}
			case "Badge": {
				const reconnect = reconnectMessage(missingColumns(el.text));
				if (reconnect) return <Text key={id}>{reconnect}</Text>;
				return (
					<Badge key={id} variant={el.variant ?? "secondary"}>
						{String(resolve(el.text) ?? "")}
					</Badge>
				);
			}
			case "Alert":
				return (
					<Alert
						key={id}
						variant={
							el.variant === "danger"
								? "destructive"
								: el.variant === "warning"
									? "warning"
									: "default"
						}
					>
						<AlertTitle>{el.title}</AlertTitle>
						{el.description ? (
							<AlertDescription>{el.description}</AlertDescription>
						) : null}
					</Alert>
				);
			case "EmptyState":
				return (
					<Empty
						key={id}
						appearance="quiet"
						title={el.title}
						description={el.description}
					/>
				);
			case "SandboxSlot": {
				const html = buildAppRuntimeDocument({
					"server.js": "",
					"client.js": el.clientCode,
				});
				return (
					<div
						key={id}
						className="overflow-hidden rounded-lg border border-kumo-line"
						style={el.height ? { minHeight: el.height } : undefined}
					>
						<AppRuntimeFrame
							html={html}
							title={el.title}
							onCall={async (method) =>
								method === "context"
									? { ok: true, value: { state } }
									: { ok: false, error: "unknown_method" }
							}
						/>
					</div>
				);
			}
		}
	};

	return (
		<section
			ref={setSurfaceRoot}
			data-catalog-surface
			data-theme={scopedMode ? "tedix" : undefined}
			data-mode={scopedMode}
			className={cn(
				"min-w-0",
				scopedMode && "min-h-full bg-kumo-canvas text-kumo-default",
			)}
		>
			<div className="mx-auto flex w-full max-w-6xl min-w-0 flex-col gap-4 p-4 sm:p-6">
				<header className="flex flex-wrap items-start justify-between gap-3">
					<div className="flex min-w-0 flex-col gap-1">
						{config.title ? (
							<Text as="h1" role="title" weight="semibold">
								{config.title}
							</Text>
						) : null}
						{config.subtitle ? (
							<Text as="p" role="body" tone="secondary">
								{config.subtitle}
							</Text>
						) : null}
					</div>
					<div className="ms-auto flex shrink-0 items-center gap-1">
						{colorMode === undefined ? (
							<AppThemeButton
								mode={mode}
								compact
								onToggle={() =>
									workspaceId
										? workspaceTheme.toggle()
										: setLocalMode(mode === "dark" ? "light" : "dark")
								}
							/>
						) : null}
						{sampleRows ? null : <CatalogTsxExport config={config} />}
					</div>
				</header>
				{failedRead ? (
					<LoadError
						title={
							shared
								? "Dashboard data couldn't be loaded"
								: "Catalog data couldn't be loaded"
						}
						error={shared ? undefined : failedRead.error}
						help={
							shared
								? "Try again or check that you have access to its workspace sheets."
								: undefined
						}
						onRetry={() => runAction({ kind: "refresh" })}
						retrying={failedRead.isFetching}
					/>
				) : isLoading ? (
					<LoadingArea label="Loading catalog data" />
				) : missingSheet ? (
					<LoadError
						title="A dashboard sheet is missing"
						help="Ask the app owner to check which sheets are connected to the dashboard."
						onRetry={() => runAction({ kind: "refresh" })}
						retrying={activeReads.some((query) => query.isFetching)}
					/>
				) : (
					renderElement(config.root)
				)}
			</div>
		</section>
	);
}
