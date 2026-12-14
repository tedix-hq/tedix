import { formatDateTime } from "@/lib/time";
import {
	CalendarBlankIcon,
	CheckIcon,
	CodeIcon,
	CopyIcon,
	DownloadSimpleIcon,
} from "@phosphor-icons/react";
import { useQueries, useQuery } from "@tanstack/react-query";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type {
	CatalogAction,
	CatalogElement,
	CatalogSurfaceConfig,
} from "@tedix/api-contract/schemas/os-catalog-surface";
import {
	exportCatalogSurfaceToTsx,
	type ProjectedSheetRow,
	projectWorkbookSheetRows,
	readStatePath,
	resolveCatalogValue,
	writeStatePath,
} from "@tedix/api-contract/utils/catalog-surface";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	useCallback,
	useEffect,
	useMemo,
	useState,
	type ReactNode,
} from "react";
import { AppRuntimeFrame } from "@/components/app-runtime-frame";
import { AppThemeButton } from "@/components/app-theme-button";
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
import { CodeBlock } from "@/components/kumo/code";
import { DatePicker } from "@/components/kumo/date-picker";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/kumo/dialog";
import { Empty } from "@/components/kumo/empty";
import { MetricGrid, MetricItem } from "@/components/kumo/metric-grid";
import {
	Popover,
	PopoverContent,
	PopoverTitle,
	PopoverTrigger,
} from "@/components/kumo/popover";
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
import { toast } from "@/components/kumo/toast";
import {
	buildAppRuntimeDocument,
	outputIdForSlot,
} from "@/lib/app-runtime-host";
import {
	outputDetailQueryOptions,
	workspaceResourcesQueryOptions,
} from "@/lib/query-options/workspaces";
import {
	formatNumber,
	formatCount,
	useOsFormattingPreferences,
} from "@/lib/format";
import {
	type OsThemeMode,
	useOsTheme,
	useWorkspaceGadgetTheme,
} from "@/lib/theme";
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

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
/** Widest bar in chart units, so a few days across a wide card stay crisp. */
const MAX_BAR_WIDTH = 20;
const BAR_GAP = 3;

/** `2026-11-28` as a short day label (`Nov 28`); other categories pass through. */
function formatCategoryLabel(raw: string, long = false): string {
	if (!ISO_DAY.test(raw)) return raw;
	const date = new Date(`${raw}T00:00:00Z`);
	if (Number.isNaN(date.getTime())) return raw;
	return formatDateTime(
		date,
		long
			? {
					weekday: "short",
					month: "short",
					day: "numeric",
					year: "numeric",
					timeZone: "UTC",
				}
			: { month: "short", day: "numeric", timeZone: "UTC" },
	);
}

function niceStep(raw: number): number {
	const magnitude = 10 ** Math.floor(Math.log10(raw));
	const normalized = raw / magnitude;
	const nice =
		normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10;
	return nice * magnitude;
}

/**
 * Y-axis ticks on round steps (1, 2, 5, 10, …). Whole-number series never get
 * fractional ticks: a max of 4 or less counts up by one.
 */
function axisTicks(min: number, max: number, integers: boolean): number[] {
	const low = min;
	const high = max === min ? min + 1 : max;
	if (integers && high - low <= 4) {
		const ticks: number[] = [];
		for (let v = Math.floor(low); v <= Math.ceil(high); v++) ticks.push(v);
		return ticks;
	}
	let step = niceStep((high - low) / 4);
	if (integers) step = Math.max(1, step);
	const decimals = Math.max(0, -Math.floor(Math.log10(step)));
	const start = Math.floor(low / step) * step;
	const end = Math.ceil(high / step) * step;
	const ticks: number[] = [];
	for (let v = start; v <= end + step / 2; v += step)
		ticks.push(Math.round(v * 10 ** decimals) / 10 ** decimals);
	return ticks;
}

function formatChartNumber(value: number): string {
	return formatNumber(value, {
		maximumFractionDigits: 2,
		notation: Math.abs(value) >= 10_000 ? "compact" : "standard",
	});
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
	useOsFormattingPreferences();
	const [activeIndex, setActiveIndex] = useState<number | null>(null);
	const count = Math.max(
		categories.length,
		...series.map((s) => s.values.length),
		0,
	);
	if (count === 0 || series.length === 0) {
		return <Empty appearance="quiet" title="No chart data" />;
	}
	const nums = series.flatMap((s) =>
		s.values.filter((v) => Number.isFinite(v)),
	);
	const ticks = axisTicks(
		nums.length ? Math.min(0, ...nums) : 0,
		nums.length ? Math.max(0, ...nums) : 1,
		nums.every((v) => Number.isInteger(v)),
	);
	const yMin = ticks[0]!;
	const yMax = ticks.at(-1)!;
	const tickLabels = ticks.map(formatChartNumber);
	const W = 640;
	const H = Math.max(140, height);
	const pad = {
		top: 12,
		right: 12,
		bottom: 28,
		left: Math.max(28, 12 + 7 * Math.max(...tickLabels.map((t) => t.length))),
	};
	const plotW = W - pad.left - pad.right;
	const plotH = H - pad.top - pad.bottom;
	const yOf = (v: number) =>
		pad.top + plotH - ((v - yMin) / (yMax - yMin)) * plotH;
	const bandW = plotW / count;
	const colorOf = (s: (typeof series)[number], idx: number) =>
		CHART_PALETTE[((s.tone ?? idx + 1) - 1) % CHART_PALETTE.length]!;
	const barSeries = series.filter((s) => (s.type ?? chartType) === "bar");
	// Any bars put every point in the middle of its day's band.
	const banded = barSeries.length > 0;
	const xOf = (i: number) =>
		banded
			? pad.left + bandW * (i + 0.5)
			: count === 1
				? pad.left + plotW / 2
				: pad.left + (i / (count - 1)) * plotW;
	const barW = Math.max(
		2,
		Math.min(
			MAX_BAR_WIDTH,
			(bandW * 0.7 - (barSeries.length - 1) * BAR_GAP) / barSeries.length,
		),
	);
	const groupW = barSeries.length * barW + (barSeries.length - 1) * BAR_GAP;
	const zeroY = yOf(Math.max(yMin, Math.min(0, yMax)));
	const labelStep = Math.max(1, Math.ceil(count / 7));
	const activeX = activeIndex === null ? 0 : xOf(activeIndex);
	const activePct = (activeX / W) * 100;

	return (
		<div
			className="relative flex min-w-0 flex-col gap-2"
			role="region"
			aria-label={label}
			onMouseLeave={() => setActiveIndex(null)}
		>
			<svg viewBox={`0 0 ${W} ${H}`} className="block w-full overflow-visible">
				<g aria-hidden="true">
					{ticks.map((tick, step) => {
						const y = yOf(tick);
						return (
							<g key={tick}>
								<line
									x1={pad.left}
									x2={W - pad.right}
									y1={y}
									y2={y}
									stroke="var(--border)"
									strokeDasharray={tick === 0 ? undefined : "3 3"}
								/>
								<text
									x={pad.left - 8}
									y={y + 4}
									textAnchor="end"
									fill="var(--muted-foreground)"
									fontSize="11"
									className="tabular-nums"
								>
									{tickLabels[step]}
								</text>
							</g>
						);
					})}
					{Array.from({ length: count }, (_, i) =>
						i % labelStep === 0 && categories[i] ? (
							<text
								key={i}
								x={xOf(i)}
								y={H - 8}
								textAnchor={
									banded || count === 1
										? "middle"
										: i === 0
											? "start"
											: i === count - 1
												? "end"
												: "middle"
								}
								fill="var(--muted-foreground)"
								fontSize="11"
							>
								{formatCategoryLabel(categories[i]!)}
							</text>
						) : null,
					)}
				</g>

				{activeIndex !== null ? (
					banded ? (
						<rect
							aria-hidden="true"
							x={pad.left + bandW * activeIndex}
							y={pad.top}
							width={bandW}
							height={plotH}
							rx={4}
							fill="var(--muted-foreground)"
							opacity={0.08}
						/>
					) : (
						<line
							aria-hidden="true"
							x1={activeX}
							x2={activeX}
							y1={pad.top}
							y2={pad.top + plotH}
							stroke="var(--muted-foreground)"
							strokeOpacity={0.6}
							strokeDasharray="3 3"
						/>
					)
				) : null}

				<g aria-hidden="true">
					{series.map((s, idx) => {
						const kind = s.type ?? chartType;
						const color = colorOf(s, idx);
						if (kind === "bar") {
							const bIdx = barSeries.indexOf(s);
							const baseOpacity = barSeries.length < series.length ? 0.5 : 0.9;
							return (
								<g key={s.name}>
									{s.values.map((v, i) => {
										if (!Number.isFinite(v) || v === 0) return null;
										const vy = yOf(v);
										return (
											<rect
												key={i}
												x={xOf(i) - groupW / 2 + bIdx * (barW + BAR_GAP)}
												y={Math.min(vy, zeroY)}
												width={barW}
												height={Math.max(1.5, Math.abs(zeroY - vy))}
												rx={Math.min(3, barW / 3)}
												fill={color}
												opacity={
													activeIndex === null || activeIndex === i
														? baseOpacity
														: baseOpacity * 0.55
												}
											/>
										);
									})}
								</g>
							);
						}
						const pts = s.values
							.map((v, i) =>
								Number.isFinite(v) ? ([i, xOf(i), yOf(v)] as const) : null,
							)
							.filter(
								(p): p is readonly [number, number, number] => p !== null,
							);
						if (!pts.length) return null;
						const areaD =
							kind === "area" && pts.length > 1
								? [
										`M ${pts[0]![1]} ${zeroY}`,
										...pts.map(([, x, y]) => `L ${x} ${y}`),
										`L ${pts.at(-1)![1]} ${zeroY} Z`,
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
										points={pts.map(([, x, y]) => `${x},${y}`).join(" ")}
									/>
								) : null}
								{pts.map(([i, x, y]) =>
									i === activeIndex ? (
										<circle
											key={i}
											cx={x}
											cy={y}
											r={4.5}
											fill={color}
											stroke="var(--card)"
											strokeWidth={2}
										/>
									) : count <= 24 || pts.length === 1 ? (
										<circle key={i} cx={x} cy={y} r={2.75} fill={color} />
									) : null,
								)}
							</g>
						);
					})}
				</g>

				<g>
					{Array.from({ length: count }, (_, i) => (
						<rect
							key={i}
							x={pad.left + bandW * i}
							y={pad.top}
							width={bandW}
							height={plotH}
							fill="transparent"
							tabIndex={0}
							role="graphics-symbol"
							aria-label={`${categories[i] ? formatCategoryLabel(categories[i]!, true) : i + 1}: ${series.map((s) => `${s.name} ${s.values[i] !== undefined ? formatChartNumber(s.values[i]!) : "–"}`).join(", ")}`}
							onMouseEnter={() => setActiveIndex(i)}
							onFocus={() => setActiveIndex(i)}
							onBlur={() => setActiveIndex(null)}
						/>
					))}
				</g>
			</svg>

			{activeIndex !== null ? (
				<div
					data-chart-tooltip
					className="pointer-events-none absolute top-1 z-10 grid min-w-36 gap-1 rounded-lg bg-kumo-control px-2.5 py-2 shadow-tedix-floating ring ring-kumo-line"
					style={{
						left: `${activePct}%`,
						transform:
							activePct > 60
								? "translateX(calc(-100% - 12px))"
								: "translateX(12px)",
					}}
				>
					{categories[activeIndex] ? (
						<Text as="span" role="caption" weight="semibold">
							{formatCategoryLabel(categories[activeIndex]!, true)}
						</Text>
					) : null}
					{series.map((s, idx) => (
						<span
							key={s.name}
							className="grid grid-cols-[auto_1fr_auto] items-center gap-2"
						>
							<span
								aria-hidden="true"
								className="inline-block size-2 rounded-xs"
								style={{ backgroundColor: colorOf(s, idx) }}
							/>
							<Text as="span" role="caption" tone="secondary">
								{s.name}
							</Text>
							<Text
								as="span"
								role="caption"
								weight="medium"
								className="tabular-nums"
							>
								{s.values[activeIndex] !== undefined
									? formatChartNumber(s.values[activeIndex]!)
									: "–"}
							</Text>
						</span>
					))}
				</div>
			) : null}

			{series.length > 1 ? (
				<div className="flex flex-wrap items-center gap-3">
					{series.map((s, idx) => (
						<span key={s.name} className="inline-flex items-center gap-1.5">
							<span
								className="inline-block size-2.5 rounded-xs"
								style={{ backgroundColor: colorOf(s, idx) }}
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

type CatalogDateFilterState = { preset?: string; from?: string; to?: string };
/** The range Kumo's DatePicker selects in `range` mode. */
type DayRange = { from: Date | undefined; to?: Date | undefined };

function isoDayToDate(day: string | undefined): Date | undefined {
	return day && ISO_DAY.test(day) ? new Date(`${day}T00:00:00Z`) : undefined;
}

function dateToIsoDay(date: Date | undefined): string | undefined {
	return date ? date.toISOString().slice(0, 10) : undefined;
}

function customRangeLabel(from?: string, to?: string): string | null {
	if (from && to)
		return from === to
			? formatCategoryLabel(from)
			: `${formatCategoryLabel(from)} – ${formatCategoryLabel(to)}`;
	if (from) return `From ${formatCategoryLabel(from)}`;
	if (to) return `Until ${formatCategoryLabel(to)}`;
	return null;
}

/** Preset pills plus a Kumo popover for a custom From–To range. */
function CatalogDateRangeFilter({
	label,
	presets,
	value,
	allowCustomRange,
	container,
	onChange,
}: {
	label: string;
	presets: ReadonlyArray<{ value: string; label: string }>;
	value: CatalogDateFilterState;
	allowCustomRange?: boolean;
	container?: HTMLElement | null;
	onChange: (next: CatalogDateFilterState) => void;
}) {
	useOsFormattingPreferences();
	const [open, setOpen] = useState(false);
	const [draft, setDraft] = useState<DayRange | undefined>();
	const isRange = value.preset === "range";
	const activeRange = isRange ? customRangeLabel(value.from, value.to) : null;
	const draftLabel = customRangeLabel(
		dateToIsoDay(draft?.from),
		dateToIsoDay(draft?.to),
	);
	return (
		<div
			role="group"
			aria-label={label}
			className="flex flex-wrap items-center gap-2"
		>
			<SegmentedControl
				ariaLabel={label}
				value={isRange ? "" : (value.preset ?? presets[0]!.value)}
				options={presets.map((p) => ({ value: p.value, label: p.label }))}
				onValueChange={(preset) => onChange({ ...value, preset })}
			/>
			{allowCustomRange ? (
				<Popover
					open={open}
					onOpenChange={(next) => {
						if (next)
							setDraft({
								from: isoDayToDate(value.from),
								to: isoDayToDate(value.to),
							});
						setOpen(next);
					}}
				>
					<PopoverTrigger
						render={
							<Button
								variant={isRange ? "secondary" : "outline"}
								size="sm"
								aria-label={
									activeRange ? `Custom range, ${activeRange}` : "Custom range"
								}
								data-active={isRange || undefined}
							/>
						}
					>
						<CalendarBlankIcon aria-hidden size={14} />
						<span className="tabular-nums">
							{activeRange ?? "Custom range"}
						</span>
					</PopoverTrigger>
					<PopoverContent
						align="end"
						className="w-auto p-0"
						container={container}
					>
						<PopoverTitle className="sr-only">Custom range</PopoverTitle>
						<DatePicker
							mode="range"
							timeZone="UTC"
							selected={draft}
							defaultMonth={draft?.from ?? draft?.to}
							onChange={(range) => setDraft(range)}
						/>
						<div className="flex items-center justify-between gap-3 border-t border-kumo-hairline p-2">
							<Text
								as="span"
								role="caption"
								tone="secondary"
								className="tabular-nums"
							>
								{draftLabel ?? "Pick a start and end day"}
							</Text>
							<div className="flex items-center gap-1.5">
								<Button
									variant="ghost"
									size="sm"
									onClick={() => {
										onChange({ preset: presets[0]!.value });
										setOpen(false);
									}}
								>
									Clear
								</Button>
								<Button
									size="sm"
									disabled={!draft?.from}
									onClick={() => {
										const from = dateToIsoDay(draft?.from);
										onChange({
											preset: "range",
											from,
											to: dateToIsoDay(draft?.to) ?? from,
										});
										setOpen(false);
									}}
								>
									Apply
								</Button>
							</div>
						</div>
					</PopoverContent>
				</Popover>
			) : null}
		</div>
	);
}

/** Shows the surface as a runtime-app `client.tsx` to copy or download. */
function CatalogTsxExport({ config }: { config: CatalogSurfaceConfig }) {
	const [open, setOpen] = useState(false);
	const [copied, setCopied] = useState(false);
	const source = useMemo(
		() => (open ? exportCatalogSurfaceToTsx(config) : ""),
		[open, config],
	);
	useEffect(() => {
		if (!copied) return;
		const timer = setTimeout(() => setCopied(false), 2_000);
		return () => clearTimeout(timer);
	}, [copied]);
	const copy = async () => {
		try {
			await navigator.clipboard.writeText(source);
			setCopied(true);
		} catch {
			toast.error("Could not copy. Select the code and copy it instead.");
		}
	};
	const download = () => {
		const url = URL.createObjectURL(
			new Blob([source], { type: "text/plain;charset=utf-8" }),
		);
		const link = document.createElement("a");
		link.href = url;
		link.download = "client.tsx";
		document.body.append(link);
		link.click();
		link.remove();
		setTimeout(() => URL.revokeObjectURL(url), 1_000);
	};
	return (
		<Dialog open={open} onOpenChange={setOpen}>
			<DialogTrigger render={<Button variant="ghost" size="sm" />}>
				<CodeIcon aria-hidden size={16} />
				<span className="sr-only sm:not-sr-only">Export TSX</span>
			</DialogTrigger>
			<DialogContent size="xl">
				<DialogHeader>
					<DialogTitle>Export as client.tsx</DialogTitle>
					<DialogDescription>
						This dashboard as an editable runtime app. Paste it into an app's
						client.tsx to change how it looks or works. The app needs
						outputs.read on the same sheets.
					</DialogDescription>
				</DialogHeader>
				<CodeBlock
					lang="tsx"
					code={source}
					className="max-h-[60vh] min-w-0 overflow-auto"
				/>
				<DialogFooter>
					<Button variant="outline" onClick={download}>
						<DownloadSimpleIcon aria-hidden size={16} />
						Download
					</Button>
					<Button onClick={() => void copy()}>
						{copied ? (
							<CheckIcon aria-hidden size={16} />
						) : (
							<CopyIcon aria-hidden size={16} />
						)}
						<span role="status">{copied ? "Copied" : "Copy code"}</span>
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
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
													<Button
														type="button"
														variant="ghost"
														size="sm"
														className="inline-flex !h-auto items-center gap-1 !p-0 text-inherit"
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
													</Button>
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
														formatCount(raw)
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
	colorMode,
	sampleRows,
}: {
	config: CatalogSurfaceConfig;
	workspaceId?: string;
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
		queries: (sampleRows ? [] : resolvedOutputIds).map(({ outputId }) => ({
			...outputDetailQueryOptions(outputId ?? ""),
			enabled: Boolean(outputId),
		})),
	});

	const sheetsBySource = useMemo(() => {
		if (sampleRows) return sampleRows;
		const map: Record<string, readonly ProjectedSheetRow[]> = {};
		resolvedOutputIds.forEach(({ sourceKey, source }, idx) => {
			const content = outputQueries[idx]?.data?.currentRevision.content;
			map[sourceKey] = projectWorkbookSheetRows(content, source.sheetTitle);
		});
		return map;
	}, [resolvedOutputIds, outputQueries, sampleRows]);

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
							const val = resolve(metric.value);
							const desc =
								metric.description !== undefined
									? resolve(metric.description)
									: undefined;
							const badgeText =
								metric.badge !== undefined ? resolve(metric.badge) : undefined;
							const formatted =
								typeof val === "number" ? formatCount(val) : String(val ?? "–");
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
									{formatCount(n)}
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
				{renderElement(config.root)}
			</div>
		</section>
	);
}
