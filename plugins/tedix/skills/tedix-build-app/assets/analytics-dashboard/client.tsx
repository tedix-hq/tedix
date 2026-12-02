import { useEffect, useMemo, useState } from "react";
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
	workbook?: {
		sheets?: Array<{
			title?: string;
			rows?: Array<Array<SheetCell | string | number | null>>;
		}>;
	};
}

function readRows(content: any): Array<Record<string, any>> {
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
	const sheet = content?.workbook?.sheets?.[0];
	if (!sheet?.rows || sheet.rows.length < 2) return [];
	const headers = (sheet.rows[0] ?? []).map((cell: any, i: number) => {
		const raw = cell && typeof cell === "object" ? cell.value : cell;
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

function DashboardApp() {
	const [loading, setLoading] = useState(true);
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

	const load = async () => {
		setLoading(true);
		setError("");
		try {
			const ctx = await (window as any).tedix.call("context");
			const cfg = ctx.settings ?? {};
			setSettings(cfg);
			document.documentElement.lang = cfg.locale ?? "en";
			const [actBody, snapBody] = await Promise.all([
				cfg.activitySlot
					? (window as any).tedix
							.call("outputs.read", { slot: cfg.activitySlot })
							.catch(() => null)
					: Promise.resolve(null),
				cfg.snapshotsSlot
					? (window as any).tedix
							.call("outputs.read", { slot: cfg.snapshotsSlot })
							.catch(() => null)
					: Promise.resolve(null),
			]);
			setActivity(readRows(actBody));
			setSnapshots(readRows(snapBody));
		} catch (err: any) {
			setError(err?.message ?? "failed");
		} finally {
			setLoading(false);
		}
	};

	useEffect(() => {
		void load();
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
	const upvoteSum = filtered.reduce(
		(sum, r) => sum + (Number(r[cols.score ?? "Upvotes"]) || 0),
		0,
	);

	const groupTop = (field: string): Array<[string, number]> => {
		const counts = new Map<string, number>();
		for (const r of filtered) {
			const k = String(r[field] ?? "").trim();
			if (k) counts.set(k, (counts.get(k) ?? 0) + 1);
		}
		return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
	};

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

	if (loading) {
		return (
			<Page title={copy.title ?? "Loading"}>
				<Skeleton lines={4} height={28} />
			</Page>
		);
	}

	return (
		<Page
			title={copy.title}
			subtitle={copy.subtitle}
			actions={
				<Button onClick={() => void load()}>
					<Icon name="refresh" size={15} />
					<span>{copy.reload ?? "Reload"}</span>
				</Button>
			}
		>
			{error ? <Alert>{copy.failed ?? error}</Alert> : null}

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
					presets={
						copy.presets ?? [
							["all", "All"],
							["30d", "30d"],
						]
					}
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
						{filtered.length ? (
							<HorizontalBars
								label={copy.topChannels ?? "Top channels"}
								entries={groupTop(cols.channel ?? "Channel")}
							/>
						) : (
							<EmptyState title={copy.empty ?? "No items"} />
						)}
					</Card>
					<Card title={copy.topTopics ?? "Top topics"}>
						{filtered.length ? (
							<HorizontalBars
								label={copy.topTopics ?? "Top topics"}
								entries={groupTop(cols.topic ?? "Topic")}
							/>
						) : (
							<EmptyState title={copy.empty ?? "No items"} />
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
						empty={copy.empty ?? "No history yet"}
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
						empty={copy.empty ?? "No items"}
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
		</Page>
	);
}

createRoot(document.getElementById("app")!).render(<DashboardApp />);
