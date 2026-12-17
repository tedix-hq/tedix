import { ClockCounterClockwise } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useContext } from "react";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	LoadError,
} from "@/components/kumo/alert";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/kumo/empty";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { WorkActorDirectoryContext } from "@/components/work-actor-avatar";
import type { osApi } from "@/lib/api";
import { useOsFormattingPreferences } from "@/lib/format";
import { isAuthorizationError } from "@/lib/orpc-error";
import { tediChangeTrailQueryOptions } from "@/lib/query-options/tedis";
import { absoluteTime, relativeTime } from "@/lib/time";
import { useTediNames } from "@/lib/use-tedi-names";
import type { ActorDirectory } from "@/lib/work-actor";

type TrailEvent = Awaited<
	ReturnType<typeof osApi.audit.getByResource>
>["data"][number];

function metadataOf(event: TrailEvent): Record<string, unknown> {
	return event.metadata && typeof event.metadata === "object"
		? (event.metadata as Record<string, unknown>)
		: {};
}

function text(value: unknown): string | null {
	return typeof value === "string" && value.trim() ? value : null;
}

/** One plain sentence for what changed; unknown shapes stay generic. */
export function describeTediChange(event: TrailEvent): string {
	const meta = metadataOf(event);
	switch (event.action) {
		case "tedi.permission.turned_on":
		case "tedi.permission.turned_off": {
			const verb = event.action === "tedi.permission.turned_on" ? "on" : "off";
			const name = text(meta.activityName);
			return name
				? `Turned ${verb} the permission “${name}”`
				: `Turned a permission ${verb}`;
		}
		case "tedi.policy_pack.pinned": {
			const version =
				typeof meta.version === "number" ? ` version ${meta.version}` : "";
			const reason = text(meta.changeReason);
			const verb = text(meta.restoredFromRevisionId) ? "Restored" : "Pinned";
			return `${verb} policy pack${version}${reason ? ` — ${reason}` : ""}`;
		}
		case "tedi.governance.updated":
			if (meta.autonomy === "gated")
				return "Changed governance: actions need approval";
			if (meta.autonomy === "autonomous")
				return "Changed governance: acts without approval";
			return "Changed governance settings";
		default:
			return "Changed this tedi's settings";
	}
}

const ACTOR_KINDS: Partial<Record<TrailEvent["actorType"], string>> = {
	user: "Member",
	tedi: "Tedi",
	api_key: "API key",
	m2m: "App",
	external_agent: "Agent",
};

/** Who made the change, by name when the directory knows them. */
export function tediChangeActor(
	event: TrailEvent,
	tediNames: Record<string, string>,
	directory: ActorDirectory,
): string {
	const known = directory.get(`${event.actorType}:${event.actorId}`)?.name;
	if (known) return known;
	if (event.actorType === "tedi" && tediNames[event.actorId])
		return tediNames[event.actorId]!;
	if (event.actorType === "service" || event.actorType === "kernel")
		return "Tedix";
	const kind = ACTOR_KINDS[event.actorType] ?? "Someone";
	return `${kind} ${event.actorId.slice(0, 8)}`;
}

function TrailEmpty() {
	return (
		<Empty appearance="quiet">
			<EmptyHeader>
				<EmptyMedia variant="icon">
					<ClockCounterClockwise size={20} />
				</EmptyMedia>
				<EmptyTitle>No changes recorded</EmptyTitle>
				<EmptyDescription>
					Nobody has changed this tedi's permissions, policy pack, or governance
					yet.
				</EmptyDescription>
			</EmptyHeader>
		</Empty>
	);
}

/**
 * A tedi's recent permission, policy pin, and governance changes from the
 * audit log, newest first. Reading it needs audit access; a member without it
 * sees a note saying so rather than a failure.
 */
export function TediChangeTrail({ tediId }: { tediId: string }) {
	useOsFormattingPreferences();
	const trail = useQuery(tediChangeTrailQueryOptions(tediId));
	const tediNames = useTediNames();
	const directory = useContext(WorkActorDirectoryContext);

	let body: ReactNode;
	if (trail.isPending) {
		body = (
			<div role="status" aria-label="Loading recent changes">
				<ListSkeleton rows={2} />
			</div>
		);
	} else if (trail.isError && isAuthorizationError(trail.error)) {
		body = (
			<Alert variant="info" data-access-note="">
				<AlertTitle>Recent changes are in the audit log</AlertTitle>
				<AlertDescription>
					You need permission to read the audit log to see who changed this
					tedi. Ask an owner or admin if you need it.
				</AlertDescription>
			</Alert>
		);
	} else if (trail.isError) {
		body = (
			<LoadError
				title="Recent changes could not be loaded"
				error={trail.error}
				onRetry={() => void trail.refetch()}
				retrying={trail.isFetching}
			/>
		);
	} else if (trail.data.data.length === 0) {
		body = <TrailEmpty />;
	} else {
		body = (
			<ul className="m-0 grid list-none gap-1.5 p-0">
				{trail.data.data.map((event) => (
					<Surface
						key={event.id}
						data-change-action={event.action}
						className="grid min-w-0 gap-0.5 px-3 py-2"
						render={<li />}
					>
						<Text as="span" role="body" tone="strong" weight="medium">
							{describeTediChange(event)}
						</Text>
						<Text as="span" role="label" tone="secondary">
							{tediChangeActor(event, tediNames, directory)} ·{" "}
							<time
								dateTime={event.timestamp}
								title={absoluteTime(event.timestamp)}
							>
								{relativeTime(event.timestamp)}
							</time>
						</Text>
					</Surface>
				))}
			</ul>
		);
	}

	return (
		<PageSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Recent changes</SectionTitle>
					<SectionDescription>
						Who changed this tedi's permissions, policy pack, or governance, and
						when.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			{body}
		</PageSection>
	);
}
