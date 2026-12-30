import { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
	Alert,
	Button,
	Card,
	Chart,
	DataTable,
	DateRangeFilter,
	EmptyState,
	Grid,
	HorizontalBars,
	Icon,
	Metric,
	Page,
	Skeleton,
	Stack,
	Tabs,
	useFocusAnchor,
} from "@tedix/gadget-ui";

interface SheetCell {
	value?: unknown;
	input?: unknown;
}

interface WorkbookContent {
	kind?: string;
	columns?: unknown[];
	rows?: unknown[][];
	workbook?: {
		sheets?: Array<{
			title?: string;
			rows?: Array<Array<SheetCell | string | number | null>>;
		}>;
	};
}

function readRows(
	content: WorkbookContent | null | undefined,
): Array<Record<string, any>> {
	if (!content || content.kind !== "sheet") return [];
	if (Array.isArray(content.columns) && Array.isArray(content.rows)) {
		const headers = content.columns.map((c: any, i: number) =>
			String(c ?? `col_${i + 1}`).trim(),
		);
		return content.rows.map((cells: any[]) => {
			const row: Record<string, any> = {};
			headers.forEach((h: string, idx: number) => {
				row[h] = cells?.[idx] ?? "";
			});
			return row;
		});
	}
	const sheet = content.workbook?.sheets?.[0];
	if (!sheet?.rows || sheet.rows.length < 2) return [];
	const headers = (sheet.rows[0] ?? []).map((cell: any, i: number) => {
		const raw =
			cell && typeof cell === "object" ? (cell.value ?? cell.input) : cell;
		return String(raw ?? `col_${i + 1}`).trim();
	});
	return sheet.rows.slice(1).map((cells: any[]) => {
		const row: Record<string, any> = {};
		headers.forEach((h: string, idx: number) => {
			const c = cells?.[idx];
			row[h] =
				c && typeof c === "object" ? (c.value ?? c.input ?? "") : (c ?? "");
		});
		return row;
	});
}

function inWindow(
	rawDate: unknown,
	windowVal: { preset: string; from?: string; to?: string },
): boolean {
	if (!windowVal || windowVal.preset === "all") return true;
	const str = String(rawDate ?? "").slice(0, 10);
	const ts = Date.parse(`${str}T00:00:00Z`);
	if (!Number.isFinite(ts)) return false;
	const now = Date.now();
	const day = 86_400_000;
	if (windowVal.preset === "7d") return ts >= now - 7 * day;
	if (windowVal.preset === "30d") return ts >= now - 30 * day;
	if (windowVal.preset === "90d") return ts >= now - 90 * day;
	if (windowVal.preset === "range") {
		if (windowVal.from && str < windowVal.from) return false;
		if (windowVal.to && str > windowVal.to) return false;
	}
	return true;
}

const DEFAULT_PRESETS: Array<[string, string]> = [
	["all", "All time"],
	["7d", "7 days"],
	["30d", "30 days"],
	["90d", "90 days"],
];

function DashboardApp() {
	const [initialLoading, setInitialLoading] = useState(true);
	const [reloading, setReloading] = useState(false);
	const [error, setError] = useState("");
	const [settings, setSettings] = useState<Record<string, any>>({});
	const [activity, setActivity] = useState<Array<Record<string, any>>>([]);
	const [snapshots, setSnapshots] = useState<Array<Record<string, any>>>([]);
	const [tab, setTab] = useState("overview");
	const [windowFilter, setWindowFilter] = useState<{
		preset: string;
		from?: string;
		to?: string;
	}>({ preset: "all" });

	const mountedRef = useRef(true);
	const loadSeqRef = useRef(0);
	const loadRef = useRef<() => Promise<void>>(async () => {});
	const lastResumeAtRef = useRef(0);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	const load = async () => {
		const seq = ++loadSeqRef.current;
		setReloading(true);
		setError("");
		try {
			const ctx = await (window as any).tedix.call("context");
			if (!mountedRef.current || seq !== loadSeqRef.current) return;

			const cfg = ctx.settings ?? {};
			setSettings(cfg);
			document.documentElement.lang = cfg.locale ?? "en";

			const activitySlot = String(cfg.activitySlot ?? "");
			if (!activitySlot) throw { code: "slot_unbound" };
			const snapshotsSlot = String(cfg.snapshotsSlot ?? "");

			const [actBody, snapBody] = await Promise.all([
				(window as any).tedix.call("outputs.read", { slot: activitySlot }),
				snapshotsSlot
					? (window as any).tedix
							.call("outputs.read", { slot: snapshotsSlot })
							.catch((err: any) => {
								if (err?.code === "slot_unbound") return null;
								throw err;
							})
					: Promise.resolve(null),
			]);
			if (!mountedRef.current || seq !== loadSeqRef.current) return;
			setActivity(readRows(actBody));
			setSnapshots(readRows(snapBody));
		} catch (err: any) {
			if (!mountedRef.current || seq !== loadSeqRef.current) return;
			setError(err?.code ?? err?.message ?? "failed");
		} finally {
			if (mountedRef.current && seq === loadSeqRef.current) {
				setInitialLoading(false);
				setReloading(false);
			}
		}
	};

	loadRef.current = load;

	useEffect(() => {
		const refreshOnResume = () => {
			if (document.visibilityState === "hidden") return;
			const now = Date.now();
			if (now - lastResumeAtRef.current < 250) return;
			lastResumeAtRef.current = now;
			void loadRef.current();
		};
		refreshOnResume();
		document.addEventListener("visibilitychange", refreshOnResume);
		window.addEventListener("focus", refreshOnResume);
		window.addEventListener("pageshow", refreshOnResume);
		return () => {
			document.removeEventListener("visibilitychange", refreshOnResume);
			window.removeEventListener("focus", refreshOnResume);
			window.removeEventListener("pageshow", refreshOnResume);
		};
	}, []);

	const copy = settings.copy ?? {};
	const cols = settings.columns ?? {};

	useFocusAnchor({
		anchor: `tab/${tab}`,
		label: `${copy.title ?? "Dashboard"} · ${tab}`,
		context: `preset=${windowFilter.preset}`,
	});

	const filtered = useMemo(
		() =>
			activity.filter((row) =>
				inWindow(row[cols.date ?? "Date"], windowFilter),
			),
		[activity, cols.date, windowFilter],
	);

	useEffect(() => {
		(window as any).tedix.registerExport("exportCsv", () => {
			const keys = [
				cols.date ?? "Date",
				cols.channel ?? "Channel",
				cols.topic ?? "Topic",
				cols.title ?? "Title",
				cols.score ?? "Upvotes",
			];
			const lines = [
				keys.join(","),
				...filtered.map((r) =>
					keys.map((k) => JSON.stringify(String(r[k] ?? ""))).join(","),
				),
			];
			return lines.join("\n");
		});
	}, [filtered, cols]);

	const latestSnap = snapshots.at(-1) ?? {};
	const latestScore = latestSnap[cols.snapshotScore ?? "Total score"] ?? "–";
	const latestContrib =
		latestSnap[cols.snapshotCount ?? "Contributions"] ?? "–";
	const upvoteSum = useMemo(
		() =>
			filtered.reduce(
				(sum, r) => sum + (Number(r[cols.score ?? "Upvotes"]) || 0),
				0,
			),
		[filtered, cols.score],
	);

	const topChannels = useMemo(() => {
		const field = cols.channel ?? "Channel";
		const counts = new Map<string, number>();
		for (const r of filtered) {
			const k = String(r[field] ?? "").trim();
			if (k) counts.set(k, (counts.get(k) ?? 0) + 1);
		}
		return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
	}, [filtered, cols.channel]);

	const topTopics = useMemo(() => {
		const field = cols.topic ?? "Topic";
		const counts = new Map<string, number>();
		for (const r of filtered) {
			const k = String(r[field] ?? "").trim();
			if (k) counts.set(k, (counts.get(k) ?? 0) + 1);
		}
		return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
	}, [filtered, cols.topic]);

	const dailyBuckets = useMemo(() => {
		const map = new Map<string, { posts: number; score: number | null }>();
		for (const s of snapshots) {
			const day = String(s[cols.snapshotDate ?? "Date"] ?? "").slice(0, 10);
			if (day) {
				map.set(day, {
					posts: 0,
					score: Number(s[cols.snapshotScore ?? "Total score"]) || 0,
				});
			}
		}
		for (const r of filtered) {
			const day = String(r[cols.date ?? "Date"] ?? "").slice(0, 10);
			if (!day) continue;
			const cur = map.get(day) ?? { posts: 0, score: null };
			cur.posts += 1;
			map.set(day, cur);
		}
		const sorted = [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
		return {
			categories: sorted.map(([d]) => d),
			scores: sorted.map(([, v]) => v.score ?? 0),
			posts: sorted.map(([, v]) => v.posts),
		};
	}, [snapshots, filtered, cols]);

	if (initialLoading) {
		return (
			<Page title={copy.title ?? "Dashboard"}>
				<Skeleton lines={4} height={28} />
			</Page>
		);
	}

	const hasAnyData = activity.length > 0 || snapshots.length > 0;
	const resetWindowAction =
		windowFilter.preset !== "all" && activity.length > 0 ? (
			<Button onClick={() => setWindowFilter({ preset: "all" })}>
				{copy.resetPeriod ?? "Show all dates"}
			</Button>
		) : null;

	return (
		<Page
			title={copy.title}
			subtitle={copy.subtitle}
			actions={
				<Button disabled={reloading} onClick={() => void load()}>
					<Icon name="refresh" size={15} />
					<span>{copy.reload ?? "Reload"}</span>
				</Button>
			}
		>
			{error ? <Alert>{copy.failed ?? error}</Alert> : null}

			{hasAnyData ? (
				<>
					<Stack direction="horizontal" gap="sm">
						<Tabs
							id="dash"
							label={copy.tabsLabel ?? "Sections"}
							items={[
								["overview", copy.tabOverview ?? "Overview"],
								["trajectory", copy.tabTrajectory ?? "Trajectory"],
								["items", copy.tabItems ?? "Items"],
							]}
							value={tab}
							onChange={setTab}
						/>
						<DateRangeFilter
							label={copy.periodLabel ?? "Date range"}
							presets={copy.presets ?? DEFAULT_PRESETS}
							value={windowFilter}
							allowRange={true}
							labels={{ from: copy.from ?? "From", to: copy.to ?? "To" }}
							onChange={setWindowFilter}
						/>
					</Stack>

					<Grid columns={4}>
						<Metric
							label={copy.kpiScore ?? "Account score"}
							value={String(latestScore)}
							sparkline={dailyBuckets.scores.filter((n) => n > 0)}
						/>
						<Metric
							label={copy.kpiContributions ?? "Contributions"}
							value={String(latestContrib)}
						/>
						<Metric
							label={copy.kpiUpvotes ?? "Upvotes"}
							value={String(upvoteSum)}
						/>
						<Metric
							label={copy.kpiItems ?? "Items"}
							value={String(filtered.length)}
						/>
					</Grid>

					{tab === "overview" ? (
						<Grid columns={2}>
							<Card title={copy.topChannels ?? "Top channels"}>
								{topChannels.length > 0 ? (
									<HorizontalBars
										label={copy.topChannels ?? "Top channels"}
										entries={topChannels}
									/>
								) : (
									<EmptyState
										title={
											copy.empty ?? "No items in the selected date window."
										}
										action={resetWindowAction}
									/>
								)}
							</Card>
							<Card title={copy.topTopics ?? "Top topics"}>
								{topTopics.length > 0 ? (
									<HorizontalBars
										label={copy.topTopics ?? "Top topics"}
										entries={topTopics}
									/>
								) : (
									<EmptyState
										title={
											copy.empty ?? "No items in the selected date window."
										}
										action={resetWindowAction}
									/>
								)}
							</Card>
						</Grid>
					) : null}

					{tab === "trajectory" ? (
						<Card title={copy.trajectoryTitle ?? "Score & Activity"}>
							<Chart
								label={copy.trajectoryTitle ?? "Score & Activity"}
								type="combo"
								categories={dailyBuckets.categories}
								series={[
									{
										name: copy.seriesScore ?? "Score",
										type: "line",
										values: dailyBuckets.scores,
									},
									{
										name: copy.seriesPosts ?? "Daily items",
										type: "bar",
										values: dailyBuckets.posts,
									},
								]}
								empty={copy.empty ?? "No history in the selected date window."}
							/>
						</Card>
					) : null}

					{tab === "items" ? (
						<Card title={copy.tableCaption ?? "Items"}>
							<DataTable
								caption={copy.tableCaption ?? "Items"}
								searchable={true}
								searchPlaceholder={copy.searchPlaceholder ?? "Filter…"}
								rows={filtered}
								empty={copy.empty ?? "No items in the selected date window."}
								columns={[
									{ key: cols.date ?? "Date", label: cols.date ?? "Date" },
									{
										key: cols.channel ?? "Channel",
										label: cols.channel ?? "Channel",
									},
									{ key: cols.title ?? "Title", label: cols.title ?? "Title" },
									{
										key: cols.score ?? "Upvotes",
										label: cols.score ?? "Upvotes",
										end: true,
									},
								]}
							/>
						</Card>
					) : null}
				</>
			) : !error ? (
				<Card>
					<EmptyState
						title={copy.emptySheetTitle ?? copy.empty ?? "No sheet rows yet"}
						body={copy.emptySheetBody ?? ""}
					/>
				</Card>
			) : null}
		</Page>
	);
}

createRoot(document.getElementById("app")!).render(<DashboardApp />);
