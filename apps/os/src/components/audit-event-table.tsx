import { ClockCounterClockwise } from "@phosphor-icons/react";
import { useContext } from "react";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { ClipboardText } from "@/components/kumo/clipboard-text";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { ListEmpty } from "@/components/list-state";
import {
	WorkActorAvatar,
	WorkActorDirectoryContext,
} from "@/components/work-actor-avatar";
import {
	type ActorTone,
	type AuditActorType,
	type AuditEvent,
	actorLabel,
	actorTone,
	actorTypeLabel,
	auditEventLabel,
	auditResourceLabel,
	auditTargetName,
	formatAuditMetadata,
} from "@/components/audit-labels";
import { useOsFormattingPreferences } from "@/lib/format";
import { absoluteTime, relativeTime } from "@/lib/time";

export const ACTOR_TONE_BADGE_VARIANTS: Record<ActorTone, BadgeVariant> = {
	neutral: "secondary",
	active: "info",
	done: "success",
	warn: "warning",
};

export function AuditIdentity({
	event,
	tediNames,
}: {
	event: AuditEvent;
	tediNames: Record<string, string>;
}) {
	const directory = useContext(WorkActorDirectoryContext);
	const name = actorLabel(event, tediNames, directory);
	return (
		<span className="inline-flex min-w-0 items-center gap-2">
			{name && (
				<WorkActorAvatar
					actor={{ type: event.actorType, id: event.actorId }}
					name={name}
					detail={`${actorTypeLabel(event.actorType)}: ${event.actorId}`}
					className="max-sm:min-h-11 max-sm:min-w-11 coarse:min-h-11 coarse:min-w-11"
				/>
			)}
			<span className="min-w-0">
				<AuditActorChip actorType={event.actorType} />
				{name && (
					<Text as="span" role="label" className="block truncate">
						{name}
					</Text>
				)}
				{name && (
					<Text
						as="span"
						role="label"
						tone="secondary"
						className="block truncate"
						title={event.actorId}
					>
						{event.actorId.slice(0, 8)}
					</Text>
				)}
			</span>
		</span>
	);
}

export function AuditActorChip({ actorType }: { actorType: AuditActorType }) {
	const tone = actorTone(actorType);
	return (
		<Badge variant={ACTOR_TONE_BADGE_VARIANTS[tone]} data-tone={tone}>
			{actorTypeLabel(actorType)}
		</Badge>
	);
}

export function AuditEventRow({
	event,
	events,
	tediNames = {},
	onInspect,
}: {
	event: AuditEvent;
	/** The other loaded events, which may name what this one is about. */
	events?: readonly AuditEvent[];
	tediNames?: Record<string, string>;
	onInspect?: (event: AuditEvent) => void;
}) {
	useOsFormattingPreferences();
	const target = auditTargetName(event, events, tediNames) ?? event.resourceId;
	return (
		<li className="relative flex min-w-0 items-start gap-3 px-3 py-3 has-[button]:hover:bg-kumo-tint has-[button:focus-visible]:ring-2 has-[button:focus-visible]:ring-kumo-focus">
			<span className="flex min-w-0 flex-1 flex-col gap-1">
				<AuditIdentity event={event} tediNames={tediNames} />
				{/* The exact action string stays on title — filters take exact values. */}
				<Text
					role="body"
					tone="strong"
					weight="medium"
					as="strong"
					truncate
					title={event.action}
				>
					{auditEventLabel(event)}
				</Text>
				<Text role="label" tone="secondary" as="span" truncate>
					{auditResourceLabel(event.resourceType)}
					{target ? ` · ${target}` : ""}
					{" · "}
					<time
						dateTime={event.timestamp}
						title={absoluteTime(event.timestamp)}
					>
						{relativeTime(event.timestamp)}
					</time>
					{event.ipAddress ? ` · from ${event.ipAddress}` : ""}
				</Text>
			</span>
			{onInspect && (
				<Button
					variant="ghost"
					size="sm"
					className="min-h-11 shrink-0"
					onClick={() => onInspect(event)}
					aria-label={`View details for ${event.action} event`}
				>
					Details
				</Button>
			)}
		</li>
	);
}

/**
 * The desktop audit projection is a Kumo table, rather than a second list
 * recipe. It keeps the fields people scan across immutable event records in
 * stable columns, while the existing row recipe remains the narrow-screen
 * representation where that density would force horizontal scanning.
 */
export function AuditEventTable({
	events,
	tediNames = {},
	onInspect,
}: {
	events: readonly AuditEvent[];
	tediNames?: Record<string, string>;
	onInspect?: (event: AuditEvent) => void;
}) {
	useOsFormattingPreferences();
	return (
		<div className="hidden lg:block">
			<Table aria-label="Audit events" scrollLabel="Audit events table">
				<TableHeader>
					<TableRow>
						<TableHead>Actor</TableHead>
						<TableHead>Action</TableHead>
						<TableHead>Resource</TableHead>
						<TableHead>Source</TableHead>
						<TableHead>When</TableHead>
						{onInspect && <TableHead>Details</TableHead>}
					</TableRow>
				</TableHeader>
				<TableBody>
					{events.map((event) => {
						const target =
							auditTargetName(event, events, tediNames) ?? event.resourceId;
						return (
							<TableRow
								key={event.id}
								className="relative has-[button]:hover:bg-kumo-tint has-[button:focus-visible]:ring-2 has-[button:focus-visible]:ring-kumo-focus"
							>
								<TableCell className="max-w-52">
									<AuditIdentity event={event} tediNames={tediNames} />
								</TableCell>
								<TableCell className="max-w-60">
									<Text
										role="body"
										weight="medium"
										as="span"
										truncate
										className="block"
										title={event.action}
									>
										{auditEventLabel(event)}
									</Text>
								</TableCell>
								<TableCell className="max-w-60">
									<Text
										role="label"
										tone="secondary"
										as="span"
										truncate
										className="block"
										title={event.resourceId ?? undefined}
									>
										{auditResourceLabel(event.resourceType)}
										{target ? ` · ${target}` : ""}
									</Text>
								</TableCell>
								<TableCell className="max-w-40 text-kumo-subtle">
									<span
										className="block truncate"
										title={event.ipAddress ?? undefined}
									>
										{event.ipAddress ?? "—"}
									</span>
								</TableCell>
								<TableCell className="text-kumo-subtle">
									<time
										dateTime={event.timestamp}
										title={absoluteTime(event.timestamp)}
									>
										{relativeTime(event.timestamp)}
									</time>
								</TableCell>
								{onInspect && (
									<TableCell>
										<Button
											variant="ghost"
											size="sm"
											className="min-h-11"
											onClick={() => onInspect(event)}
											aria-label={`View details for ${event.action} event`}
										>
											Details
										</Button>
									</TableCell>
								)}
							</TableRow>
						);
					})}
				</TableBody>
			</Table>
		</div>
	);
}

export function AuditEventDetails({
	event,
	tediNames = {},
}: {
	event: AuditEvent;
	tediNames?: Record<string, string>;
}) {
	const directory = useContext(WorkActorDirectoryContext);
	const actor = actorLabel(event, tediNames, directory);
	// Identifiers truncate in a copyable field instead of wrapping across the
	// phone dialog; prose values stay as text.
	const fields: [label: string, value: string, copyable?: boolean][] = [
		["Actor", actor ?? actorTypeLabel(event.actorType)],
		["Actor type", actorTypeLabel(event.actorType)],
		["Actor ID", event.actorId, true],
		["Action", event.action],
		["Resource type", event.resourceType],
		["Resource ID", event.resourceId ?? "Not recorded", !!event.resourceId],
		["Source IP", event.ipAddress ?? "Not recorded"],
		["User agent", event.userAgent ?? "Not recorded"],
		["Event ID", event.id, true],
		["Organization ID", event.organizationId, true],
	];

	return (
		<div className="grid min-w-0 gap-4">
			<dl className="grid min-w-0 gap-x-4 gap-y-3 sm:grid-cols-2">
				{fields.map(([label, value, copyable]) => (
					<div key={label} className="min-w-0">
						<dt className="text-kumo-subtle type-tedix-label">{label}</dt>
						<dd className="min-w-0 break-all text-kumo-default type-tedix-body">
							{copyable ? (
								<ClipboardText text={value} className="min-w-0 max-w-full" />
							) : (
								value
							)}
						</dd>
					</div>
				))}
			</dl>
			<Surface className="min-w-0 p-3">
				<Text role="label" tone="secondary" as="h3">
					Metadata
				</Text>
				<pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all text-kumo-default type-tedix-label">
					{formatAuditMetadata(event.metadata)}
				</pre>
			</Surface>
		</div>
	);
}

export function AuditEmpty({ filtered }: { filtered: boolean }) {
	return (
		<ListEmpty
			icon={<ClockCounterClockwise size={20} />}
			title={
				filtered ? "No audit events match this filter" : "No audit events yet"
			}
			description={
				filtered
					? "Clear the filter to see every recorded event."
					: "Every action by a person, tedi, or service is recorded here as it happens. Events appear once someone in your organization starts working."
			}
		/>
	);
}
