import type { AppRuntimeFormatters } from "../../lib/app-runtime-formatting";
import { CustomChart } from "echarts/charts";
import { GridComponent } from "echarts/components";
import { graphic, init, use } from "echarts/core";
import { SVGRenderer } from "echarts/renderers";
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Button } from "../../components/kumo/button";

use([GridComponent, CustomChart, SVGRenderer]);

const metrics = [
	"total",
	"open",
	"moving",
	"stuck",
	"landedUnverified",
	"waitingOnPerson",
] as const;
type Metric = (typeof metrics)[number];
type Work = { id: string; title: string };
type Wave = Work & {
	disposition: string;
	startedAt: string | null;
	endedAt: string | null;
};
type Progress = {
	readAt: string;
	counts: Record<Metric, number>;
	signalCoverage: number;
	epic: Work | null;
	waves: Wave[];
	exceptions: (Work & { signalKinds: string[]; landedUnverified: boolean })[];
	blockers: {
		blockedId: string;
		blockerId: string | null;
		blockerTitle: string | null;
	}[];
};
const areaMetrics = ["running", "ready", "blocked"] as const;
type AreaMetric = (typeof areaMetrics)[number];
type AreaSummary = {
	counts: Record<AreaMetric, number>;
	moreWork: boolean;
	week?: {
		completed: number;
		landed: number;
		open: number;
		previous: { completed: number; landed: number };
	};
	decisions: { id: string; subject: string }[];
	moreDecisions: boolean;
};
type Area = {
	projectId: string;
	name: string;
	data: Progress | null;
	summary?: AreaSummary;
};
type Labels = Record<
	| Metric
	| AreaMetric
	| "decisions"
	| "week"
	| "completed"
	| "landed"
	| "stillOpen"
	| "noChange"
	| "noDecisions"
	| "moreDecisions"
	| "moreWork"
	| "title"
	| "area"
	| "reload"
	| "loading"
	| "unavailable"
	| "partial"
	| "waves"
	| "work"
	| "start"
	| "end"
	| "blockers"
	| "outside"
	| "attention"
	| "ongoing"
	| "unrecorded"
	| "empty"
	| "linkFailed",
	string
>;
type Settings = {
	baseUrl: string;
	areas?: unknown[];
	areaSummary?: boolean;
	locale: string;
	labels: Labels;
	signals: Record<string, string>;
};

declare const tedix: {
	format: AppRuntimeFormatters;
	call(method: "context"): Promise<{ settings: Settings }>;
	call(method: "app.call", args: { method: "progress" }): Promise<Area[]>;
	call(method: "app.openLink", args: { url: string }): Promise<unknown>;
};

function WaveChart({ data, label }: { data: Progress; label: string }) {
	const node = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const container = node.current;
		if (!container) return;
		const chart = init(container, undefined, { renderer: "svg" });
		const bars = data.waves.flatMap((wave, index) => {
			const end =
				wave.endedAt ?? (wave.disposition === "accepted" ? data.readAt : null);
			if (
				!wave.startedAt ||
				!end ||
				Date.parse(end) < Date.parse(wave.startedAt)
			)
				return [];
			return [[index, Date.parse(wave.startedAt), Date.parse(end)]];
		});
		const draw = () => {
			const styles = getComputedStyle(document.documentElement);
			const fg = styles.getPropertyValue("--tedix-fg").trim() || "CanvasText";
			const border =
				styles.getPropertyValue("--tedix-border").trim() || "GrayText";
			const accent =
				styles.getPropertyValue("--tedix-primary").trim() || "AccentColor";
			chart.setOption({
				animation: false,
				grid: { left: 70, right: 24, top: 8, bottom: 36 },
				xAxis: {
					type: "time",
					axisLabel: {
						color: fg,
						hideOverlap: true,
						formatter: (value: number) =>
							tedix.format.date(value, { dateStyle: "medium" }),
					},
					splitLine: { lineStyle: { color: border } },
				},
				yAxis: {
					type: "category",
					inverse: true,
					axisLabel: { color: fg },
					data: data.waves.map(
						({ title }) => title.match(/^wave\s+\d+[a-z0-9]*/i)?.[0] ?? title,
					),
				},
				series: [
					{
						type: "custom",
						data: bars,
						encode: { x: [1, 2], y: 0 },
						renderItem: (
							params: { coordSys: unknown },
							api: {
								coord(value: number[]): number[];
								value(index: number): number;
							},
						) => {
							const start = api.coord([api.value(1), api.value(0)]);
							const end = api.coord([api.value(2), api.value(0)]);
							const shape = graphic.clipRectByRect(
								{
									x: start[0]!,
									y: start[1]! - 6,
									width: Math.max(2, end[0]! - start[0]!),
									height: 12,
								},
								params.coordSys as {
									x: number;
									y: number;
									width: number;
									height: number;
								},
							);
							return shape
								? { type: "rect", shape, style: { fill: accent } }
								: undefined;
						},
					},
				],
			});
		};
		draw();
		const resize = new ResizeObserver(() => chart.resize());
		resize.observe(container);
		const theme = new MutationObserver(draw);
		window.addEventListener("tedix/formatting", draw);
		theme.observe(document.documentElement, { attributes: true });
		return () => {
			resize.disconnect();
			theme.disconnect();
			window.removeEventListener("tedix/formatting", draw);
			chart.dispose();
		};
	}, [data]);
	return (
		<div
			ref={node}
			role="img"
			aria-label={label}
			style={{ height: Math.max(140, data.waves.length * 22 + 48) }}
		/>
	);
}

function Dashboard({ settings }: { settings: Settings }) {
	const { labels, signals } = settings;
	const [rows, setRows] = useState<Area[]>([]);
	const [busy, setBusy] = useState(true);
	const [error, setError] = useState("");
	const [, setFormattingRevision] = useState(0);
	useEffect(() => {
		const refresh = () => setFormattingRevision((revision) => revision + 1);
		window.addEventListener("tedix/formatting", refresh);
		return () => window.removeEventListener("tedix/formatting", refresh);
	}, []);
	const number = tedix.format.count;
	const date = (value: string) =>
		tedix.format.date(value, { dateStyle: "medium" });

	async function load() {
		setBusy(true);
		setError("");
		try {
			setRows(await tedix.call("app.call", { method: "progress" }));
		} catch {
			setRows([]);
			setError(labels.unavailable);
		} finally {
			setBusy(false);
		}
	}
	useEffect(() => {
		void load();
	}, []);

	function workLink(id: string, title: string, kind = "items") {
		const url = new URL(
			`/work/${kind}/${encodeURIComponent(id)}`,
			settings.baseUrl,
		).href;
		return (
			<a
				href={url}
				translate="no"
				onClick={(event) => {
					event.preventDefault();
					void tedix
						.call("app.openLink", { url })
						.catch(() => setError(labels.linkFailed));
				}}
			>
				{title}
			</a>
		);
	}

	function blockers(data: Progress, id: string) {
		return data.blockers
			.filter((edge) => edge.blockedId === id)
			.map((edge, index) => (
				<li key={edge.blockerId ?? index}>
					{edge.blockerId && edge.blockerTitle
						? workLink(edge.blockerId, edge.blockerTitle)
						: labels.outside}
				</li>
			));
	}

	function countValue(data: Progress, key: Metric) {
		const value = number(data.counts[key]);
		return data.signalCoverage < data.counts.open &&
			(key === "stuck" || key === "waitingOnPerson")
			? value + "+"
			: value;
	}

	const area = rows[0];
	const data = area?.data;
	const areaSummary = settings.areaSummary === true;
	const overview = areaSummary || Boolean(settings.areas);
	return (
		<main aria-busy={busy}>
			<style>{`
			:root{background:var(--tedix-bg,Canvas);color:var(--tedix-fg,CanvasText);font:15px/1.5 var(--tedix-font,system-ui)}
			body{margin:0}main{max-width:76rem;margin:auto;padding:clamp(12px,3vw,32px)}
			header{display:flex;justify-content:space-between;align-items:start;gap:12px;margin-bottom:16px}
			h1,h2{margin:0}h1{font-size:clamp(1.25rem,3vw,1.65rem)}h2{font-size:1.12rem;margin-block:22px 10px}
			button.reload{font:inherit;min-height:44px;background:var(--tedix-surface,Canvas);color:inherit;border:1px solid var(--tedix-border,GrayText);border-radius:8px;padding:8px 14px;cursor:pointer}
			button.reload:disabled{opacity:.55}a{color:inherit;text-underline-offset:3px;display:inline-flex;align-items:center;min-height:44px}
			:is(a,button):focus-visible{outline:2px solid var(--tedix-primary,AccentColor);outline-offset:3px}
			.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(124px,1fr));gap:10px;margin:0}
			.tiles div,.table{border:1px solid var(--tedix-border,GrayText);border-radius:var(--tedix-radius,10px);background:var(--tedix-surface,Canvas)}
			.tiles div{padding:10px 12px}.tiles dt{color:var(--tedix-muted-fg,GrayText)}.tiles dd{font-size:1.5rem;font-variant-numeric:tabular-nums;margin:0}
			.areas{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,20rem),1fr));gap:14px;align-items:start}
			.area-card{min-width:0;padding:16px;border:1px solid var(--tedix-border,GrayText);border-radius:var(--tedix-radius,10px);background:var(--tedix-surface,Canvas);overflow-wrap:anywhere}
			.area-card h2{margin:0 0 12px}.area-card h3{font-size:1rem;margin:16px 0 0}
			.area-card .tiles{grid-template-columns:repeat(3,minmax(0,1fr));gap:6px}
			.area-card .tiles div{padding:6px;background:var(--tedix-muted,Canvas)}
			.area-card ul{margin:0;padding-inline-start:20px}
			.table{overflow:auto}table{width:100%;border-collapse:collapse;text-align:start}th,td{text-align:start;vertical-align:middle;padding:8px 12px}thead th{background:var(--tedix-muted,Canvas)}
			tbody tr+tr{border-top:1px solid var(--tedix-border,GrayText)}td ul{margin:0;padding-inline-start:18px}td ul:empty{display:none}
			td time{white-space:nowrap}p[role=alert]{color:var(--tedix-danger,CanvasText)}
		`}</style>
			<header>
				<h1 translate={overview || !area ? undefined : "no"}>
					{overview
						? labels.title
						: (data?.epic?.title ?? area?.name ?? labels.title)}
				</h1>
				<Button
					className="reload"
					variant="outline"
					type="button"
					disabled={busy}
					onClick={() => void load()}
				>
					{labels.reload}
				</Button>
			</header>
			{busy && <p role="status">{labels.loading}</p>}
			{error && <p role="alert">{error}</p>}
			{areaSummary && (
				<div className="areas">
					{rows.map(({ projectId, name, summary }) => (
						<section className="area-card" key={projectId}>
							<h2 translate="no">{name}</h2>
							{summary ? (
								<>
									<dl className="tiles">
										{areaMetrics.map((metric) => (
											<div key={metric}>
												<dt>{labels[metric]}</dt>
												<dd>
													{number(summary.counts[metric])}
													{summary.moreWork ? "+" : ""}
												</dd>
											</div>
										))}
									</dl>
									{summary.moreWork && <p>{labels.moreWork}</p>}
									{summary.week && (
										<>
											<h3>{labels.week}</h3>
											<dl className="tiles" data-week-progress>
												{(["completed", "landed"] as const).map((key) => {
													const change =
														summary.week![key] - summary.week!.previous[key];
													return (
														<div key={key}>
															<dt>{labels[key]}</dt>
															<dd>
																{number(summary.week![key])}{" "}
																<small>
																	{change === 0
																		? labels.noChange
																		: `${change > 0 ? "+" : "−"}${number(Math.abs(change))}`}
																</small>
															</dd>
														</div>
													);
												})}
												<div>
													<dt>{labels.stillOpen}</dt>
													<dd>{number(summary.week.open)}</dd>
												</div>
											</dl>
										</>
									)}
									<h3>{labels.decisions}</h3>
									{summary.decisions.length > 0 && (
										<ul>
											{summary.decisions.map(({ id, subject }) => (
												<li key={id}>
													{workLink(id, subject, "interactions")}
												</li>
											))}
										</ul>
									)}
									{summary.moreDecisions && <p>{labels.moreDecisions}</p>}
									{!summary.moreDecisions && summary.decisions.length === 0 && (
										<p>{labels.noDecisions}</p>
									)}
								</>
							) : (
								<p role="alert">{labels.unavailable}</p>
							)}
						</section>
					))}
				</div>
			)}
			{rows.some(
				({ data }) => data && data.signalCoverage < data.counts.open,
			) && <p role="status">{labels.partial}</p>}
			{overview && !areaSummary && rows.length > 0 && (
				<div className="table">
					<table>
						<thead>
							<tr>
								<th scope="col">{labels.area}</th>
								{metrics.map((key) => (
									<th scope="col" key={key}>
										{labels[key]}
									</th>
								))}
							</tr>
						</thead>
						<tbody>
							{rows.map(({ projectId, name, data }) => (
								<tr key={projectId}>
									<th scope="row" translate="no">
										{name}
									</th>
									{data ? (
										metrics.map((key) => (
											<td key={key}>{countValue(data, key)}</td>
										))
									) : (
										<td colSpan={metrics.length}>{labels.unavailable}</td>
									)}
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
			{!overview && area && !data && <p role="alert">{labels.unavailable}</p>}
			{!overview && data && (
				<>
					<dl className="tiles">
						{metrics.map((key) => (
							<div key={key}>
								<dt>{labels[key]}</dt>
								<dd>{countValue(data, key)}</dd>
							</div>
						))}
					</dl>
					{data.epic && (
						<section>
							<h2>{labels.waves}</h2>
							{data.waves.length === 0 ? (
								<p>{labels.empty}</p>
							) : (
								<>
									{data.waves.some(
										(wave) =>
											wave.startedAt &&
											(wave.endedAt || wave.disposition === "accepted"),
									) && <WaveChart data={data} label={labels.waves} />}
									<div className="table">
										<table>
											<thead>
												<tr>
													{[
														labels.work,
														labels.start,
														labels.end,
														labels.blockers,
													].map((label) => (
														<th scope="col" key={label}>
															{label}
														</th>
													))}
												</tr>
											</thead>
											<tbody>
												{data.waves.map((wave) => (
													<tr key={wave.id}>
														<th scope="row">{workLink(wave.id, wave.title)}</th>
														<td>
															{wave.startedAt ? (
																<time dateTime={wave.startedAt}>
																	{date(wave.startedAt)}
																</time>
															) : (
																labels.unrecorded
															)}
														</td>
														<td>
															{wave.endedAt ? (
																<time dateTime={wave.endedAt}>
																	{date(wave.endedAt)}
																</time>
															) : wave.startedAt &&
															  wave.disposition === "accepted" ? (
																labels.ongoing
															) : (
																labels.unrecorded
															)}
														</td>
														<td>
															<ul>{blockers(data, wave.id)}</ul>
														</td>
													</tr>
												))}
											</tbody>
										</table>
									</div>
								</>
							)}
						</section>
					)}
					<section>
						<h2>{labels.attention}</h2>
						{data.exceptions.length === 0 ? (
							<p>{labels.empty}</p>
						) : (
							<div className="table">
								<table>
									<thead>
										<tr>
											<th scope="col">{labels.work}</th>
											<th scope="col">{labels.attention}</th>
											<th scope="col">{labels.blockers}</th>
										</tr>
									</thead>
									<tbody>
										{data.exceptions.map((item) => (
											<tr key={item.id}>
												<th scope="row">{workLink(item.id, item.title)}</th>
												<td>
													{[
														...item.signalKinds.map((kind) => signals[kind]),
														...(item.landedUnverified
															? [labels.landedUnverified]
															: []),
													].join(", ")}
												</td>
												<td>
													<ul>{blockers(data, item.id)}</ul>
												</td>
											</tr>
										))}
									</tbody>
								</table>
							</div>
						)}
					</section>
				</>
			)}
		</main>
	);
}

const root = createRoot(document.getElementById("app")!);
void tedix
	.call("context")
	.then(({ settings }) => root.render(<Dashboard settings={settings} />));
