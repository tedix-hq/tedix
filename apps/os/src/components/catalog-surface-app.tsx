import { useQueries, useQuery } from "@tanstack/react-query";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type {
	CatalogAction,
	CatalogElement,
	CatalogSurfaceConfig,
} from "@tedix/api-contract/schemas/os-catalog-surface";
import {
	type ProjectedSheetRow,
	projectWorkbookSheetRows,
	readStatePath,
	resolveCatalogValue,
	writeStatePath,
} from "@tedix/api-contract/utils/catalog-surface";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { useCallback, useMemo, useState, type ReactNode } from "react";
import { AppRuntimeFrame } from "@/components/app-runtime-frame";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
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
import { Input } from "@/components/kumo/input";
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
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import {
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@/components/kumo/tabs";
import { Text } from "@/components/kumo/text";
import {
	buildAppRuntimeDocument,
	outputIdForSlot,
} from "@/lib/app-runtime-host";
import {
	outputDetailQueryOptions,
	workspaceResourcesQueryOptions,
} from "@/lib/os-query-options";
import { cn } from "@/lib/utils";
import { offerWorkspaceChatDraft } from "@/lib/workspace-chat-draft-handoff";

const DEFAULT_DATE_PRESETS = [
	{ value: "all", label: "All" },
	{ value: "7d", label: "7d" },
	{ value: "30d", label: "30d" },
	{ value: "90d", label: "90d" },
] as const;

const CHART_PALETTE = [
	"var(--primary)",
	"var(--tedix-status-info)",
	"var(--tedix-status-success)",
	"var(--tedix-status-warning)",
	"var(--tedix-status-danger)",
	"var(--muted-foreground)",
] as const;

function openSafeExternalUrl(raw: string) {
	try {
		const parsed = new URL(raw);
		if (parsed.protocol === "https:") {
			window.open(parsed.href, "_blank", "noopener,noreferrer");
		}
	} catch {
		// Ignore malformed URLs.
	}
}

function CatalogSvgChart({
	label,
	chartType = "line",
	height = 220,
	categories,
	series,
}: {
	label: string;
	chartType?: "line" | "bar" | "area" | "combo";
	height?: number;
	categories: readonly string[];
	series: ReadonlyArray<{
		name: string;
		type?: "line" | "bar" | "area";
		tone?: 1 | 2 | 3 | 4 | 5 | 6;
		values: readonly number[];
	}>;
}) {
	const [activeIndex, setActiveIndex] = useState<number | null>(null);
	const count = Math.max(
		categories.length,
		...series.map((s) => s.values.length),
		0,
	);
	if (count === 0 || series.length === 0) {
		return <Empty appearance="quiet" title="No chart data" />;
	}
	const W = 640;
	const H = Math.max(140, height);
	const pad = { top: 16, right: 16, bottom: 28, left: 48 };
	const plotW = W - pad.left - pad.right;
	const plotH = H - pad.top - pad.bottom;
	const nums = series.flatMap((s) =>
		s.values.filter((v) => Number.isFinite(v)),
	);
	const rawMax = nums.length ? Math.max(0, ...nums) : 1;
	const rawMin = nums.length ? Math.min(0, ...nums) : 0;
	const span = rawMax - rawMin || 1;
	const yOf = (v: number) => pad.top + plotH - ((v - rawMin) / span) * plotH;
	const xOf = (i: number) =>
		count === 1 ? pad.left + plotW / 2 : pad.left + (i / (count - 1)) * plotW;
	const bandW = plotW / count;
	const barSeries = series.filter((s) => (s.type ?? chartType) === "bar");
	const xStep = Math.max(1, Math.ceil(count / 7));

	return (
		<div
			className="relative flex min-w-0 flex-col gap-2"
			role="region"
			aria-label={label}
		>
			<svg viewBox={`0 0 ${W} ${H}`} className="block w-full overflow-visible">
				<g aria-hidden="true">
					{[0, 1, 2, 3].map((step) => {
						const ratio = step / 3;
						const val = Math.round((rawMin + span * ratio) * 10) / 10;
						const y = pad.top + plotH - plotH * ratio;
						return (
							<g key={step}>
								<line
									x1={pad.left}
									x2={W - pad.right}
									y1={y}
									y2={y}
									stroke="var(--border)"
									strokeDasharray={step === 0 ? undefined : "3 3"}
								/>
								<text
									x={pad.left - 8}
									y={y + 4}
									textAnchor="end"
									fill="var(--muted-foreground)"
									fontSize="11"
								>
									{val.toLocaleString("en-US")}
								</text>
							</g>
						);
					})}
					{Array.from({ length: count }, (_, i) =>
						i % xStep === 0 && categories[i] ? (
							<text
								key={i}
								x={chartType === "bar" ? pad.left + bandW * (i + 0.5) : xOf(i)}
								y={H - 6}
								textAnchor="middle"
								fill="var(--muted-foreground)"
								fontSize="11"
							>
								{categories[i]}
							</text>
						) : null,
					)}
				</g>

				<g aria-hidden="true">
					{series.map((s, idx) => {
						const kind = s.type ?? chartType;
						const color =
							CHART_PALETTE[((s.tone ?? idx + 1) - 1) % CHART_PALETTE.length]!;
						if (kind === "bar") {
							const bIdx = barSeries.indexOf(s);
							const groupW = Math.min(36, bandW * 0.72);
							const singleW = Math.max(
								3,
								groupW / Math.max(1, barSeries.length) - 2,
							);
							const zeroY = yOf(0);
							return (
								<g key={s.name}>
									{s.values.map((v, i) => {
										if (!Number.isFinite(v)) return null;
										const center =
											chartType === "bar"
												? pad.left + bandW * (i + 0.5)
												: xOf(i);
										const x = center - groupW / 2 + bIdx * (singleW + 2);
										const vy = yOf(v);
										return (
											<rect
												key={i}
												x={x}
												y={Math.min(vy, zeroY)}
												width={singleW}
												height={Math.max(2, Math.abs(zeroY - vy))}
												rx={2}
												fill={color}
												opacity={barSeries.length < series.length ? 0.45 : 0.9}
											/>
										);
									})}
								</g>
							);
						}
						const pts = s.values
							.map((v, i) =>
								Number.isFinite(v) ? ([xOf(i), yOf(v)] as const) : null,
							)
							.filter((p): p is readonly [number, number] => p !== null);
						if (!pts.length) return null;
						const areaD =
							kind === "area" && pts.length > 1
								? [
										`M ${pts[0]![0]} ${yOf(rawMin)}`,
										...pts.map(([x, y]) => `L ${x} ${y}`),
										`L ${pts.at(-1)![0]} ${yOf(rawMin)} Z`,
									].join(" ")
								: null;
						return (
							<g key={s.name}>
								{areaD ? <path d={areaD} fill={color} opacity={0.14} /> : null}
								{pts.length > 1 ? (
									<polyline
										fill="none"
										stroke={color}
										strokeWidth={2.25}
										strokeLinecap="round"
										strokeLinejoin="round"
										points={pts.map(([x, y]) => `${x},${y}`).join(" ")}
									/>
								) : null}
								{count <= 24 || pts.length === 1
									? pts.map(([x, y], pIdx) => (
											<circle key={pIdx} cx={x} cy={y} r={3} fill={color} />
										))
									: null}
							</g>
						);
					})}
				</g>

				{activeIndex !== null ? (
					<line
						x1={
							chartType === "bar"
								? pad.left + bandW * (activeIndex + 0.5)
								: xOf(activeIndex)
						}
						x2={
							chartType === "bar"
								? pad.left + bandW * (activeIndex + 0.5)
								: xOf(activeIndex)
						}
						y1={pad.top}
						y2={pad.top + plotH}
						stroke="var(--muted-foreground)"
						strokeDasharray="2 2"
					/>
				) : null}

				<g>
					{Array.from({ length: count }, (_, i) => (
						<rect
							key={i}
							x={pad.left + (i / count) * plotW}
							y={pad.top}
							width={bandW}
							height={plotH}
							fill="transparent"
							tabIndex={0}
							role="graphics-symbol"
							aria-label={`${categories[i] ?? i + 1}: ${series.map((s) => `${s.name} ${s.values[i] ?? "–"}`).join(", ")}`}
							onMouseEnter={() => setActiveIndex(i)}
							onFocus={() => setActiveIndex(i)}
							onMouseLeave={() => setActiveIndex(null)}
							onBlur={() => setActiveIndex(null)}
						/>
					))}
				</g>
			</svg>

			{activeIndex !== null ? (
				<div className="pointer-events-none absolute end-2 top-2 grid gap-0.5 rounded-lg border border-kumo-line bg-kumo-elevated px-2.5 py-1.5 shadow-tedix-raised">
					{categories[activeIndex] ? (
						<Text as="span" role="caption" weight="semibold">
							{categories[activeIndex]}
						</Text>
					) : null}
					{series.map((s) => (
						<Text
							key={s.name}
							as="span"
							role="caption"
							tone="secondary"
							className="tabular-nums"
						>
							{s.name}:{" "}
							{s.values[activeIndex] !== undefined
								? s.values[activeIndex]!.toLocaleString("en-US")
								: "–"}
						</Text>
					))}
				</div>
			) : null}

			{series.length > 1 ? (
				<div className="flex flex-wrap items-center gap-3">
					{series.map((s, idx) => (
						<span key={s.name} className="inline-flex items-center gap-1.5">
							<span
								className="inline-block size-2.5 rounded-xs"
								style={{
									backgroundColor:
										CHART_PALETTE[
											((s.tone ?? idx + 1) - 1) % CHART_PALETTE.length
										],
								}}
							/>
							<Text as="span" role="caption" tone="secondary">
								{s.name}
							</Text>
						</span>
					))}
				</div>
			) : null}
		</div>
	);
}

function CatalogDataTable({
	element,
	rows,
}: {
	element: Extract<CatalogElement, { type: "DataTable" }>;
	rows: readonly Record<string, unknown>[];
}) {
	const [query, setQuery] = useState("");
	const [sortKey, setSortKey] = useState<string | null>(null);
	const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
	const [page, setPage] = useState(0);
	const pageSize = element.pageSize ?? 12;

	const filtered = useMemo(() => {
		const trimmed = query.trim().toLowerCase();
		const matching = trimmed
			? rows.filter((row) =>
					element.columns.some((col) =>
						String(row[col.key] ?? "")
							.toLowerCase()
							.includes(trimmed),
					),
				)
			: [...rows];
		if (!sortKey) return matching;
		const col = element.columns.find((c) => c.key === sortKey);
		if (!col) return matching;
		return [...matching].sort((a, b) => {
			const va = a[col.key];
			const vb = b[col.key];
			let cmp = 0;
			if (typeof va === "number" && typeof vb === "number") cmp = va - vb;
			else
				cmp = String(va ?? "").localeCompare(String(vb ?? ""), undefined, {
					numeric: true,
				});
			return sortDir === "asc" ? cmp : -cmp;
		});
	}, [rows, query, sortKey, sortDir, element.columns]);

	const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
	const safePage = Math.min(page, totalPages - 1);
	const slice = filtered.slice(safePage * pageSize, (safePage + 1) * pageSize);

	return (
		<div className="flex min-w-0 flex-col gap-3">
			{element.searchable ? (
				<SearchInput
					aria-label={element.searchPlaceholder ?? `Search ${element.caption}`}
					placeholder={element.searchPlaceholder ?? "Filter rows…"}
					value={query}
					onChange={(event) => {
						setQuery(event.currentTarget.value);
						setPage(0);
					}}
					containerClassName="max-w-xs"
				/>
			) : null}
			{filtered.length === 0 ? (
				<Empty
					appearance="quiet"
					title={element.emptyTitle ?? "No matching rows"}
					description={element.emptyDescription}
				/>
			) : (
				<>
					<div className="overflow-hidden rounded-lg border border-kumo-line">
						<Table scrollLabel={element.caption}>
							<TableHeader>
								<TableRow>
									{element.columns.map((col) => {
										const canSort = col.sortable !== false;
										const isSorted = sortKey === col.key;
										return (
											<TableHead
												key={col.key}
												scope="col"
												className={cn(col.align === "end" && "text-right")}
												aria-sort={
													!canSort
														? undefined
														: isSorted
															? sortDir === "asc"
																? "ascending"
																: "descending"
															: "none"
												}
											>
												{canSort ? (
													<button
														type="button"
														className="inline-flex cursor-pointer items-center gap-1 bg-transparent p-0 font-medium text-inherit"
														onClick={() => {
															if (sortKey === col.key) {
																setSortDir((d) =>
																	d === "asc" ? "desc" : "asc",
																);
															} else {
																setSortKey(col.key);
																setSortDir(
																	col.align === "end" ? "desc" : "asc",
																);
															}
															setPage(0);
														}}
													>
														<span>{col.label}</span>
														{isSorted ? (
															<span aria-hidden="true">
																{sortDir === "asc" ? "↑" : "↓"}
															</span>
														) : null}
													</button>
												) : (
													col.label
												)}
											</TableHead>
										);
									})}
								</TableRow>
							</TableHeader>
							<TableBody>
								{slice.map((row, rIdx) => (
									<TableRow key={rIdx}>
										{element.columns.map((col) => {
											const raw = row[col.key];
											const text = raw == null ? "" : String(raw);
											return (
												<TableCell
													key={col.key}
													label={col.label}
													className={cn(
														col.align === "end" && "text-right tabular-nums",
													)}
												>
													{col.format === "badge" && text ? (
														<Badge variant="secondary">{text}</Badge>
													) : col.format === "link" &&
													  /^https:\/\//i.test(text) ? (
														<Button
															variant="ghost"
															size="sm"
															onClick={() => openSafeExternalUrl(text)}
														>
															Open link
														</Button>
													) : col.format === "number" &&
													  typeof raw === "number" ? (
														raw.toLocaleString("en-US")
													) : (
														text
													)}
												</TableCell>
											);
										})}
									</TableRow>
								))}
							</TableBody>
						</Table>
					</div>
					{totalPages > 1 ? (
						<div className="flex items-center justify-between gap-2">
							<Button
								variant="outline"
								size="sm"
								disabled={safePage === 0}
								onClick={() => setPage((p) => Math.max(0, p - 1))}
							>
								Previous
							</Button>
							<Text
								as="span"
								role="label"
								tone="secondary"
								className="tabular-nums"
							>
								{safePage * pageSize + 1}–
								{Math.min(filtered.length, (safePage + 1) * pageSize)} of{" "}
								{filtered.length}
							</Text>
							<Button
								variant="outline"
								size="sm"
								disabled={safePage >= totalPages - 1}
								onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
							>
								Next
							</Button>
						</div>
					) : null}
				</>
			)}
		</div>
	);
}

export function CatalogSurfaceApp({
	config,
	workspaceId,
}: {
	config: CatalogSurfaceConfig;
	workspaceId?: string;
}) {
	const [state, setState] = useState<Record<string, JsonValue>>(
		() => config.state ?? {},
	);
	const resourcesQuery = useQuery({
		...workspaceResourcesQueryOptions(workspaceId ?? ""),
		enabled: Boolean(workspaceId && config.dataSources),
	});
	const sourceEntries = useMemo(
		() => Object.entries(config.dataSources ?? {}),
		[config.dataSources],
	);
	const resolvedOutputIds = useMemo(
		() =>
			sourceEntries.map(([sourceKey, source]) => ({
				sourceKey,
				source,
				outputId: workspaceId
					? outputIdForSlot(resourcesQuery.data?.items ?? [], source.slot)
					: null,
			})),
		[sourceEntries, resourcesQuery.data?.items, workspaceId],
	);
	const outputQueries = useQueries({
		queries: resolvedOutputIds.map(({ outputId }) => ({
			...outputDetailQueryOptions(outputId ?? ""),
			enabled: Boolean(outputId),
		})),
	});

	const sheetsBySource = useMemo(() => {
		const map: Record<string, readonly ProjectedSheetRow[]> = {};
		resolvedOutputIds.forEach(({ sourceKey, source }, idx) => {
			const content = outputQueries[idx]?.data?.currentRevision.content;
			map[sourceKey] = projectWorkbookSheetRows(content, source.sheetTitle);
		});
		return map;
	}, [resolvedOutputIds, outputQueries]);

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
				void resourcesQuery.refetch();
				for (const q of outputQueries) void q.refetch();
			}
		},
		[workspaceId, config.title, resourcesQuery, outputQueries],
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
				const current = isRecord(raw)
					? (raw as { preset?: string; from?: string; to?: string })
					: { preset: typeof raw === "string" ? raw : "all" };
				const presets = el.presets ?? DEFAULT_DATE_PRESETS;
				return (
					<div
						key={id}
						role="group"
						aria-label={el.label}
						className="flex flex-wrap items-center gap-2 rounded-lg border border-kumo-hairline bg-kumo-recessed/50 p-1.5"
					>
						<SegmentedControl
							ariaLabel={el.label}
							value={current.preset ?? presets[0]!.value}
							options={presets.map((p) => ({ value: p.value, label: p.label }))}
							onValueChange={(preset) =>
								setState((prev) =>
									writeStatePath(prev, el.statePath, { ...current, preset }),
								)
							}
						/>
						{el.allowCustomRange ? (
							<div className="flex flex-wrap items-center gap-2">
								<Input
									type="date"
									size="sm"
									aria-label="From date"
									value={current.from ?? ""}
									onChange={(ev) =>
										setState((prev) =>
											writeStatePath(prev, el.statePath, {
												...current,
												preset: "range",
												from: ev.currentTarget.value,
											}),
										)
									}
									className="w-36"
								/>
								<Input
									type="date"
									size="sm"
									aria-label="To date"
									value={current.to ?? ""}
									onChange={(ev) =>
										setState((prev) =>
											writeStatePath(prev, el.statePath, {
												...current,
												preset: "range",
												to: ev.currentTarget.value,
											}),
										)
									}
									className="w-36"
								/>
							</div>
						) : null}
					</div>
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
							const val = resolve(metric.value);
							const desc =
								metric.description !== undefined
									? resolve(metric.description)
									: undefined;
							const badgeText =
								metric.badge !== undefined ? resolve(metric.badge) : undefined;
							const formatted =
								typeof val === "number"
									? val.toLocaleString("en-US")
									: String(val ?? "–");
							return (
								<MetricItem
									key={`${metric.label}-${mIdx}`}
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
									{n.toLocaleString("en-US")}
								</Text>
							</div>
						))}
					</div>
				);
			}
			case "DataTable": {
				const rawRows = resolve(el.data);
				const rows = Array.isArray(rawRows)
					? rawRows.filter((r): r is Record<string, unknown> => isRecord(r))
					: [];
				return <CatalogDataTable key={id} element={el} rows={rows} />;
			}
			case "Text": {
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
			case "Badge":
				return (
					<Badge key={id} variant={el.variant ?? "secondary"}>
						{String(resolve(el.text) ?? "")}
					</Badge>
				);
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
		<section className="mx-auto flex w-full max-w-6xl min-w-0 flex-col gap-4 p-4 sm:p-6">
			{config.title || config.subtitle ? (
				<header className="flex flex-col gap-1">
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
				</header>
			) : null}
			{renderElement(config.root)}
		</section>
	);
}
