import type {
	WorkMap,
	WorkMapActor,
	WorkMapLane,
} from "@tedix/api-contract/schemas/work-map";
import { useState } from "react";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { SectionTitle } from "@/components/kumo/page";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { workMapElapsed, WorkMapSignalBadge } from "./work-map-presentation";
import { WorkEmpty } from "./work-surface-primitives";

const NOT_MOVING_PREVIEW = 15;

const LANE_VARIANT: Record<WorkMapLane["state"], BadgeVariant> = {
	up: "success",
	late: "warning",
	down: "error",
	stopped: "error",
	unknown: "warning",
};
const LANE_LABEL: Record<WorkMapLane["state"], string> = {
	up: "Up",
	late: "Late",
	down: "Down",
	stopped: "Stopped",
	unknown: "Not reporting",
};

export function WorkMapLanes({
	lanes,
	now,
	isNew,
}: {
	lanes: WorkMapLane[];
	now: number;
	isNew: (key: string) => boolean;
}) {
	return (
		<section aria-labelledby="work-map-lanes" className="grid gap-2">
			<SectionTitle id="work-map-lanes">Runners and host agent</SectionTitle>
			{lanes.length === 0 ? (
				<Text tone="secondary">No runner has reported yet.</Text>
			) : (
				<ul className="m-0 grid list-none gap-2 p-0 sm:grid-cols-2 xl:grid-cols-3">
					{lanes.map((lane) => (
						<Surface key={lane.id} render={<li />} className="grid gap-1 p-3">
							<div className="flex flex-wrap items-center gap-2">
								<Badge variant={LANE_VARIANT[lane.state]}>
									{lane.kind === "supervisor" ? "Host agent" : "Runner"}{" "}
									{LANE_LABEL[lane.state].toLowerCase()}
								</Badge>
								<Text weight="medium">
									{lane.kind === "supervisor"
										? lane.reporterId
										: `${lane.executor}${lane.kind === "duty" ? " task" : ""}`}
								</Text>
								{lane.state !== "up" &&
								isNew(`lane:${lane.id}:${lane.state}`) ? (
									<Badge variant="outline">New</Badge>
								) : null}
							</div>
							<Text role="label" tone="secondary">
								{lane.reportedAt
									? `Last heartbeat ${workMapElapsed(lane.reportedAt, now)} ago. `
									: ""}
								{lane.reason}
							</Text>
						</Surface>
					))}
				</ul>
			)}
		</section>
	);
}

export function WorkMapNotMoving({
	map,
	now,
	actorName,
	isNew,
}: {
	map: WorkMap;
	now: number;
	actorName: (actor: WorkMapActor) => string;
	isNew: (key: string) => boolean;
}) {
	const [all, setAll] = useState(false);
	const rows = all ? map.notMoving : map.notMoving.slice(0, NOT_MOVING_PREVIEW);
	return (
		<section aria-labelledby="work-map-not-moving" className="grid gap-2">
			<SectionTitle id="work-map-not-moving">
				Not moving ({map.notMoving.length})
			</SectionTitle>
			<Text role="label" tone="secondary">
				Longest first. Accepted work counts as stalled after{" "}
				{map.stalledAfterHours} hours without an event.
			</Text>
			{map.notMoving.length === 0 ? (
				<WorkEmpty
					title="Everything open is moving"
					description="No open item is held, blocked, waiting on a person or quiet past the threshold."
				/>
			) : (
				<ol className="m-0 grid list-none gap-0 divide-y divide-kumo-hairline border-y border-kumo-hairline p-0">
					{rows.map((row) => (
						<li key={row.workItemId} className="grid gap-1 py-3">
							<div className="flex flex-wrap items-center gap-2">
								<WorkMapSignalBadge kind={row.kind} />
								{row.since ? (
									<Text role="label" tone="secondary">
										for {workMapElapsed(row.since, now)}
									</Text>
								) : null}
								{isNew(`item:${row.workItemId}:${row.kind}`) ? (
									<Badge variant="outline">New</Badge>
								) : null}
								<Link href={`/work/items/${row.workItemId}`} variant="record">
									{row.title}
								</Link>
							</div>
							<Text role="label">
								<span className="font-medium">Why: </span>
								{row.blocker}
							</Text>
							<Text role="label">
								<span className="font-medium">Who must act: </span>
								{actorName(row.actor)}
								{row.interactionId ? (
									<>
										{" · "}
										<Link href={`/work/interactions/${row.interactionId}`}>
											Open the request
										</Link>
									</>
								) : null}
							</Text>
						</li>
					))}
				</ol>
			)}
			{map.notMoving.length > NOT_MOVING_PREVIEW ? (
				<div>
					<Button
						variant="secondary"
						className="min-h-11"
						onClick={() => setAll(!all)}
					>
						{all ? "Show fewer" : `Show all ${map.notMoving.length}`}
					</Button>
				</div>
			) : null}
		</section>
	);
}
