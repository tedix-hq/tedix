import type {
	WorkMap,
	WorkMapEpic,
	WorkMapItem,
} from "@tedix/api-contract/schemas/work-map";
import { useMemo } from "react";
import { Badge } from "@/components/kumo/badge";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Link } from "@/components/kumo/link";
import { Meter } from "@/components/kumo/meter";
import { SectionTitle } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { buildWorkMapGraph, type WorkMapGraph } from "./work-map-graph";
import { workMapElapsed, WorkMapSignalBadge } from "./work-map-presentation";

function SignalBadges({ item }: { item: WorkMapItem }) {
	const kinds = [...new Set(item.signals.map((signal) => signal.kind))];
	return kinds.map((kind) => <WorkMapSignalBadge key={kind} kind={kind} />);
}

function EpicNode({
	epic,
	graph,
	now,
	depth,
}: {
	epic: WorkMapEpic;
	graph: WorkMapGraph;
	now: number;
	depth: number;
}) {
	const children = graph.itemsByParent.get(epic.id) ?? [];
	const subEpics = graph.epicsByParent.get(epic.id) ?? [];
	const stuck = children.filter((item) =>
		item.signals.some((signal) => signal.kind !== "orphan"),
	).length;
	const { progress } = epic;
	return (
		<li className="grid gap-1">
			<Collapsible defaultOpen={depth === 0 && graph.rootCount <= 8}>
				<CollapsibleDefaultTrigger>
					<span className="flex flex-wrap items-center gap-2">
						<span className="font-medium">{epic.title}</span>
						<Text role="label" tone="secondary">
							{progress.completed} of {progress.total - progress.cancelled} done
							{progress.open ? ` · ${progress.open} open` : ""}
							{stuck ? ` · ${stuck} need attention` : ""}
						</Text>
					</span>
				</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent>
					<div className="grid gap-2 border-l border-kumo-hairline pl-4">
						<Meter
							label={`${epic.title} progress`}
							hideLabel
							value={Math.round(progress.percentDone * 100)}
						/>
						<Link href={`/work/items/${epic.id}`} variant="record">
							Open parent item
						</Link>
						{subEpics.length ? (
							<ul className="m-0 grid list-none gap-2 p-0">
								{subEpics.map((child) => (
									<EpicNode
										key={child.id}
										epic={child}
										graph={graph}
										now={now}
										depth={depth + 1}
									/>
								))}
							</ul>
						) : null}
						{children.length ? (
							<ul className="m-0 grid list-none gap-1 p-0">
								{children
									.filter((item) => !graph.epicIds.has(item.id))
									.map((item) => (
										<li
											key={item.id}
											className="flex flex-wrap items-center gap-2"
										>
											<Link href={`/work/items/${item.id}`} variant="record">
												{item.title}
											</Link>
											<Badge variant="outline">
												{item.disposition === "proposed"
													? "Proposed"
													: item.attemptState === "running"
														? "Running"
														: "Open"}
											</Badge>
											<SignalBadges item={item} />
											{item.lastEventAt ? (
												<Text role="label" tone="secondary">
													last activity {workMapElapsed(item.lastEventAt, now)}{" "}
													ago
												</Text>
											) : null}
										</li>
									))}
							</ul>
						) : null}
					</div>
				</CollapsibleDefaultContent>
			</Collapsible>
		</li>
	);
}

export function WorkMapPurposeTree({
	map,
	now,
}: {
	map: WorkMap;
	now: number;
}) {
	const graph = useMemo(() => buildWorkMapGraph(map), [map]);
	const { purposes, looseItemCount, orphans } = graph;
	return (
		<section aria-labelledby="work-map-purpose" className="grid gap-3">
			<SectionTitle id="work-map-purpose">Purpose and progress</SectionTitle>
			{graph.rootCount === 0 ? (
				<Text tone="secondary">No open Work Items have subtasks.</Text>
			) : (
				purposes.map(({ key, label, epics }) => (
					<div key={key} className="grid gap-2">
						{label ? <Text weight="semibold">{label}</Text> : null}
						<ul className="m-0 grid list-none gap-2 p-0">
							{epics.map((epic) => (
								<EpicNode
									key={epic.id}
									epic={epic}
									graph={graph}
									now={now}
									depth={0}
								/>
							))}
						</ul>
					</div>
				))
			)}
			<Text role="label" tone="secondary">
				{looseItemCount} open items sit outside these task trees
				{orphans.length ? `; ${orphans.length} have no purpose at all` : ""}.
			</Text>
			{orphans.length ? (
				<Collapsible>
					<CollapsibleDefaultTrigger>
						Show items with no purpose
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent>
						<ul className="m-0 grid list-none gap-1 p-0">
							{orphans.map((item) => (
								<li key={item.id} className="flex flex-wrap items-center gap-2">
									<Link href={`/work/items/${item.id}`} variant="record">
										{item.title}
									</Link>
									<SignalBadges item={item} />
								</li>
							))}
						</ul>
					</CollapsibleDefaultContent>
				</Collapsible>
			) : null}
		</section>
	);
}
