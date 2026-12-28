import { RequestFilingReview } from "@/components/request-filing-review";
import {
	ATTENTION_COPY,
	attentionCopy,
} from "@tedix/api-contract/utils/attention-copy";
import { useEffect, useState } from "react";
import type { AttentionResult } from "@tedix/api-contract/schemas/work-attention";
import {
	DEFAULT_ATTENTION_LAYOUT,
	type AttentionLayout,
} from "@tedix/api-contract/schemas/attention-layout";
import { Button } from "@/components/kumo/button";
import { Switch } from "@/components/kumo/switch";
import { Input } from "@/components/kumo/input";
import {
	Card,
	CardContent,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { Alert, AlertTitle, AlertDescription } from "@/components/kumo/alert";
import {
	Select,
	SelectTrigger,
	SelectValue,
	SelectContent,
	SelectItem,
} from "@/components/kumo/select";
import {
	attentionUpdatesSince,
	attentionTimestamp,
	duration,
	rankAttention,
} from "@/lib/attention";
import { ATTENTION_COLUMNS, AttentionColumns } from "./attention-columns";
import { AttentionContributions } from "./attention-contributions";
import { AttentionNowStrip } from "./attention-now-strip";
import { filterAttentionByProject } from "./attention-project-filter";
import "./attention-live-view.css";

const WIDGET_LABELS = {
	now: ATTENTION_COPY.now,
	contributions: ATTENTION_COPY.contributions,
	cards: ATTENTION_COPY.work,
	gaps: ATTENTION_COPY.stalled,
	unfiled: ATTENTION_COPY.unfiled,
};

export function AttentionBoard({
	data: allData,
	file,
	filing = false,
	layout = DEFAULT_ATTENTION_LAYOUT,
	saveLayout,
	saving = false,
	previousVisitAt = null,
}: {
	data: AttentionResult;
	file: (id: string, projectId: string) => void;
	filing?: boolean;
	layout?: AttentionLayout;
	saveLayout?: (layout: AttentionLayout) => void;
	saving?: boolean;
	previousVisitAt?: string | null;
}) {
	const [now, setNow] = useState(Date.now);
	const [showAllStalls, setShowAllStalls] = useState(false);
	const [editing, setEditing] = useState(false);
	const [focus, setFocus] = useState(layout.focusToday);
	const [contributor, setContributor] = useState<string | null>(null);
	const data = filterAttentionByProject(allData, layout.focusProjectId);
	useEffect(() => setContributor(null), [layout.focusProjectId]);
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, []);
	useEffect(() => setFocus(layout.focusToday), [layout.focusToday]);
	const change = (patch: Partial<AttentionLayout>) =>
		saveLayout?.({ ...layout, ...patch });
	const cards = rankAttention(data.cards, layout).filter(
		(c) =>
			!contributor ||
			c.tediName === contributor ||
			c.factoryName === contributor,
	);
	const names = new Map(data.projects.map((p) => [p.id, p.name]));
	const focusProjectName = names.get(layout.focusProjectId ?? "");
	const away = attentionUpdatesSince(data.cards, previousVisitAt);
	const widgets = {
		now: <AttentionNowStrip cards={cards} now={now} />,
		contributions: (
			<AttentionContributions
				cards={data.cards}
				now={now}
				sourceFilters={layout.sourceFilters}
				onSourceFiltersChange={
					saveLayout ? (sourceFilters) => change({ sourceFilters }) : undefined
				}
				saving={saving}
				contributor={contributor}
				onContributorChange={setContributor}
			/>
		),
		cards: (
			<AttentionColumns
				cards={cards}
				now={now}
				projectNames={names}
				hiddenColumns={layout.hiddenColumns}
				compact={layout.density === "compact"}
			/>
		),
		gaps: (
			<Card>
				<CardHeader>
					<CardTitle>{ATTENTION_COPY.stalled}</CardTitle>
				</CardHeader>
				<CardContent className="grid min-w-0 gap-3">
					{data.stalls
						?.slice(0, showAllStalls ? undefined : 10)
						.map((stall) => (
							<div
								key={stall.scopeId}
								className="min-w-0 space-y-1 break-words"
							>
								<Link href={stall.href}>
									{stall.name}: {stall.reason}
								</Link>
								<Text role="label" tone="secondary">
									{attentionCopy("resumeRequested", {
										cause: stall.cause,
										duration: duration(
											now - attentionTimestamp(stall.requestedAt),
										),
									})}
								</Text>
							</div>
						))}
					{data.stalls && data.stalls.length > 10 && (
						<Button
							variant="secondary"
							size="sm"
							aria-expanded={showAllStalls}
							onClick={() => setShowAllStalls(!showAllStalls)}
						>
							{showAllStalls
								? "Show fewer recoveries"
								: `Show ${data.stalls.length - 10} more`}
						</Button>
					)}
					{data.stalls === undefined ? (
						<Text tone="secondary">{ATTENTION_COPY.recoveryPending}</Text>
					) : !data.stalls.length ? (
						<Text tone="secondary">{ATTENTION_COPY.noStalls}</Text>
					) : null}
					{!!data.cadencePromises?.length && (
						<Text role="label" tone="secondary">
							{attentionCopy("schedulePromises", {
								kept: data.cadencePromises.filter((p) => p.status === "kept")
									.length,
								missed: data.cadencePromises.filter(
									(p) => p.status === "missed",
								).length,
							})}
						</Text>
					)}
				</CardContent>
			</Card>
		),
		unfiled: <RequestFilingReview data={allData} file={file} filing={filing} />,
	};
	return (
		<div className="min-w-0 space-y-5" data-attention-live>
			{data.stalls?.some((s) => s.needsYou) && (
				<Alert>
					<AlertTitle>{ATTENTION_COPY.waitingDecision}</AlertTitle>
					<AlertDescription>
						{data.stalls
							.filter((s) => s.needsYou)
							.map((s) => (
								<Link key={s.scopeId} href={s.href} className="block">
									{s.name}: {s.reason}
								</Link>
							))}
					</AlertDescription>
				</Alert>
			)}
			{away.length > 0 && (
				<Alert>
					<AlertTitle>{ATTENTION_COPY.away}</AlertTitle>
					<AlertDescription>
						{attentionCopy("awaySummary", {
							done: away.filter((c) => c.column === "done").length,
							waiting: away.filter((c) => c.column === "waiting").length,
							updated: away.length,
						})}
						<div className="mt-2 flex flex-wrap gap-2">
							{away.slice(0, 3).map((c) => (
								<Link key={`${c.source}:${c.id}`} href={c.href}>
									{c.title}
								</Link>
							))}
						</div>
					</AlertDescription>
				</Alert>
			)}
			{saveLayout && (
				<div className="flex min-w-0 flex-wrap items-center gap-2">
					<form
						className="flex min-w-0 flex-1 basis-full gap-2 sm:basis-auto"
						onSubmit={(e) => {
							e.preventDefault();
							change({ focusToday: focus });
						}}
					>
						<Input
							aria-label={ATTENTION_COPY.focusToday}
							placeholder="Focus today…"
							value={focus}
							maxLength={500}
							onChange={(e) => setFocus(e.target.value)}
						/>
						<Button
							type="submit"
							disabled={saving || focus === layout.focusToday}
						>
							{ATTENTION_COPY.setFocus}
						</Button>
					</form>
					<Button
						variant="outline"
						aria-expanded={editing}
						onClick={() => setEditing(!editing)}
					>
						{ATTENTION_COPY.arrange}
					</Button>
				</div>
			)}
			{editing && (
				<Card>
					<CardContent className="space-y-4 pt-4">
						<Text role="label">{ATTENTION_COPY.savedView}</Text>
						<Select
							value={layout.focusProjectId ?? "all"}
							onValueChange={(v) =>
								change({ focusProjectId: v === "all" ? null : v })
							}
							disabled={saving}
						>
							<SelectTrigger aria-label={ATTENTION_COPY.focusProject}>
								<SelectValue>
									{layout.focusProjectId
										? focusProjectName
											? attentionCopy("onlyProject", { name: focusProjectName })
											: "Project unavailable"
										: ATTENTION_COPY.allProjects}
								</SelectValue>
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="all">
									{ATTENTION_COPY.allProjects}
								</SelectItem>
								{allData.projects.map((p) => (
									<SelectItem key={p.id} value={p.id}>
										{attentionCopy("onlyProject", { name: p.name })}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
						<div className="flex flex-wrap gap-2">
							{allData.projects.map((p) => (
								<Switch
									key={p.id}
									size="sm"
									label={`Pin ${p.name}`}
									checked={layout.pinnedProjects.includes(p.id)}
									disabled={saving}
									onCheckedChange={(checked) =>
										change({
											pinnedProjects: checked
												? [...layout.pinnedProjects, p.id]
												: layout.pinnedProjects.filter((id) => id !== p.id),
										})
									}
								/>
							))}
						</div>
						<div className="flex flex-wrap gap-2">
							{ATTENTION_COLUMNS.map(([key, title]) => (
								<Switch
									key={key}
									size="sm"
									label={`${ATTENTION_COPY.show} ${title}`}
									checked={!layout.hiddenColumns.includes(key)}
									disabled={saving}
									onCheckedChange={(checked) =>
										change({
											hiddenColumns: checked
												? layout.hiddenColumns.filter((k) => k !== key)
												: [...layout.hiddenColumns, key],
										})
									}
								/>
							))}
							<Switch
								size="sm"
								label={ATTENTION_COPY.compact}
								checked={layout.density === "compact"}
								disabled={saving}
								onCheckedChange={(checked) =>
									change({ density: checked ? "compact" : "comfortable" })
								}
							/>
						</div>
						<div className="flex flex-wrap gap-2">
							{layout.widgets.map((key, i) => (
								<Button
									key={key}
									size="sm"
									variant="outline"
									disabled={saving || i === 0}
									onClick={() => {
										const widgets = [...layout.widgets];
										[widgets[i - 1], widgets[i]] = [
											widgets[i]!,
											widgets[i - 1]!,
										];
										change({ widgets });
									}}
								>
									↑ {WIDGET_LABELS[key]}
								</Button>
							))}
						</div>
						<Button
							variant="ghost"
							disabled={saving}
							onClick={() => {
								setContributor(null);
								saveLayout?.(DEFAULT_ATTENTION_LAYOUT);
							}}
						>
							{ATTENTION_COPY.reset}
						</Button>
					</CardContent>
				</Card>
			)}
			{data.truncated && (
				<Alert>
					<AlertTitle>{ATTENTION_COPY.bounded}</AlertTitle>
					<AlertDescription>{ATTENTION_COPY.boundedHelp}</AlertDescription>
				</Alert>
			)}
			<div className="attention-widgets flex flex-col gap-5">
				{layout.widgets.map((widget) => (
					<div key={widget} data-attention-widget={widget}>
						{widgets[widget]}
					</div>
				))}
			</div>
		</div>
	);
}
