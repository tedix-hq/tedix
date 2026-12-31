import { OS_WORKSPACE_INSPECTION_ACTION } from "@tedix/api-contract/schemas/os-workspace-inspections";
import type { AuditFilterValues } from "@/lib/audit-search";
import { AUDIT_ALL_RESOURCES, hasAuditFilters } from "@/lib/audit-search";
import type { osApi } from "@/lib/api";
import { humanize, sentenceCase } from "@/lib/format";
import type { ActorDirectory } from "@/lib/work-actor";

// ---------------------------------------------------------------------------
// Types (contract-derived — the audit contract exports no schema types)
// ---------------------------------------------------------------------------

/** One immutable org audit event, as `GET /audit` returns it. */
export type AuditEvent = Awaited<
	ReturnType<typeof osApi.audit.search>
>["data"][number];

export type AuditActorType = AuditEvent["actorType"];

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

/** Chip tones follow the shared OS governance-tone vocabulary. */
export type ActorTone = "neutral" | "active" | "done" | "warn";

/**
 * Human actors read as active, tedis as first-class workers, external harness
 * agents as noteworthy; kernel/service/machine callers stay neutral — being a
 * machine actor on the audit trail is normal, not a warning.
 */
export function actorTone(actorType: AuditActorType): ActorTone {
	switch (actorType) {
		case "user":
			return "active";
		case "tedi":
			return "done";
		case "external_agent":
			return "warn";
		default:
			return "neutral";
	}
}

/** Display names keep internal actor types out of the activity list. */
export const ACTOR_TYPE_LABELS: Partial<Record<AuditActorType, string>> = {
	user: "Person",
	external_agent: "Coding assistant",
	kernel: "Tedix",
	api_key: "API key",
	m2m: "M2M",
	unknown: "Unknown actor",
};

/** Words for the parts of Tedix whose stored names people never see. */
const RESOURCE_WORDS: Record<string, string> = {
	os_output: "file",
	os_gadget: "app",
	os_gadget_execution: "app run",
	os_blueprint: "template",
	os_collaboration_proposal: "suggested change",
};

export function auditResourceLabel(resourceType: string): string {
	return sentenceCase(
		RESOURCE_WORDS[resourceType] ?? resourceType.replace(/^os_/, ""),
	);
}

const ACTION_LABELS: Record<string, string> = {
	"os.output.patched": "File changed",
	"os.output.document_patched": "File changed",
	"os.output.slides_patched": "File changed",
	"os.output.sheet_range_written": "File changed",
	"os.output.revised": "File changed",
	"os.output.duplicated": "File copied",
	"os.output.commented": "Comment added to a file",
	"tedi.config_change": "Tedi settings changed",
	"tedi.provision": "Tedi created",
	"tedi.retire": "Tedi retired",
	"tedi.wake": "Tedi started",
	"member.invitation_created": "Member invited",
	"member.invitation_accepted": "Member joined the team",
	"member.permissions_set": "Member permissions changed",
};

/** One written value from the event's open metadata field. */
function recorded(event: AuditEvent, key: string): string | undefined {
	const metadata = event.metadata as Record<string, unknown> | null | undefined;
	const value = metadata?.[key];
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** What happened, with the new state when the event recorded one. */
export function auditEventLabel(event: AuditEvent): string {
	const status =
		event.action === "tedi.config_change" && recorded(event, "status");
	if (status === "paused") return "Tedi paused";
	return status
		? `Tedi set to ${humanize(status)}`
		: auditActionLabel(event.action);
}

/**
 * The name of what an event is about: recorded with it, or read from another
 * loaded event on the same record (a deleted file keeps no name of its own).
 */
export function auditTargetName(
	event: AuditEvent,
	events: readonly AuditEvent[] = [],
	tediNames: Record<string, string> = {},
): string | undefined {
	const own = (one: AuditEvent) =>
		recorded(one, "title") ?? recorded(one, "name");
	return (
		own(event) ??
		(event.resourceId && event.resourceType === "tedi"
			? tediNames[event.resourceId]
			: undefined) ??
		(event.action.startsWith("member.")
			? recorded(event, "email")
			: undefined) ??
		(event.resourceId
			? events
					.filter(
						(other) =>
							other.resourceType === event.resourceType &&
							other.resourceId === event.resourceId,
					)
					.map(own)
					.find(Boolean)
			: undefined)
	);
}

export function auditActionLabel(action: string): string {
	if (ACTION_LABELS[action]) return ACTION_LABELS[action];
	if (action === "home.tool_write" || action === "home_tool_write")
		return "Chat action";
	if (action === OS_WORKSPACE_INSPECTION_ACTION)
		return "An organization admin inspected a workspace";
	if (action.split(".").at(-1)?.toLowerCase() === "createmany")
		return "Created multiple records";
	return sentenceCase(
		action
			.replace(/^os\./, "")
			.replace(/^output(?=\.)/, "file")
			.replace(/^gadget(?=\.)/, "app")
			.replace(/^blueprint(?=\.)/, "template")
			.replaceAll(".", " "),
	);
}

export function actorTypeLabel(actorType: AuditActorType): string {
	return ACTOR_TYPE_LABELS[actorType] ?? sentenceCase(actorType);
}

/** Names use the shared actor directory; IDs remain diagnostic fields. */
export function actorLabel(
	event: AuditEvent,
	tediNames: Record<string, string> = {},
	directory: ActorDirectory = new Map(),
): string | null {
	if (event.actorType === "anonymous") return null;
	const known = directory.get(`${event.actorType}:${event.actorId}`)?.name;
	if (known) return known;
	if (event.actorType === "tedi")
		return tediNames[event.actorId] ?? "Name unavailable";
	if (event.actorType === "user" || event.actorType === "external_agent")
		return "Name unavailable";
	return event.actorId;
}

/** How many resource-type facet tabs render beside "All". */
const FACET_LIMIT = 4;

/**
 * Resource-type facets derived from returned data — `resourceType` is an open
 * string in the contract, so the filter values must come from the events
 * themselves, never a hardcoded enum. Most frequent first, name-tiebroken.
 */
export function resourceTypeFacets(
	events: readonly AuditEvent[],
	cap: number = FACET_LIMIT,
): string[] {
	const counts = new Map<string, number>();
	for (const event of events) {
		counts.set(event.resourceType, (counts.get(event.resourceType) ?? 0) + 1);
	}
	return [...counts.entries()]
		.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
		.slice(0, cap)
		.map(([type]) => type);
}

/** Audit metadata comes from an open JSON field. Render it as escaped text. */
export function formatAuditMetadata(metadata: AuditEvent["metadata"]): string {
	if (metadata == null) return "No metadata recorded";
	try {
		return JSON.stringify(metadata, null, 2) ?? "No metadata recorded";
	} catch {
		return "Metadata could not be displayed";
	}
}

/** One actor the filter suggests: an id with the name the trail shows. */
export type AuditActorOption = { id: string; label: string };

/**
 * Actors suggested by the actor filter: the people, tedis and agents in the
 * events already loaded, named the way their rows are. Typing any other actor
 * id still works; the server filters on the exact id.
 */
export function auditActorOptions(
	events: readonly AuditEvent[],
	tediNames: Record<string, string> = {},
	directory: ActorDirectory = new Map(),
): AuditActorOption[] {
	const options = new Map<string, AuditActorOption>();
	for (const event of events) {
		if (event.actorType === "anonymous" || options.has(event.actorId)) continue;
		const name = actorLabel(event, tediNames, directory);
		const type = actorTypeLabel(event.actorType);
		options.set(event.actorId, {
			id: event.actorId,
			label: name && name !== event.actorId ? `${name} (${type})` : type,
		});
	}
	return [...options.values()].sort((a, b) => a.label.localeCompare(b.label));
}

export function auditFilterSummary(applied: AuditFilterValues): string {
	if (!hasAuditFilters(applied)) return "All actions · all resource types";
	const parts = [
		applied.action || "Any action",
		applied.resourceType === AUDIT_ALL_RESOURCES ||
		applied.resourceType.trim() === ""
			? "All resource types"
			: sentenceCase(applied.resourceType),
		...(applied.actorId ? [`Actor ${applied.actorId}`] : []),
		...(applied.from || applied.to
			? [`${applied.from || "…"} to ${applied.to || "…"}`]
			: []),
	];
	const active = [
		applied.action.trim() !== "",
		applied.resourceType !== AUDIT_ALL_RESOURCES &&
			applied.resourceType.trim() !== "",
		applied.actorId.trim() !== "",
		applied.from !== "" || applied.to !== "",
	].filter(Boolean).length;
	return `${active} active · ${parts.join(" · ")}`;
}
