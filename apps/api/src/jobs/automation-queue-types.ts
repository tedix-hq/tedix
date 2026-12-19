export type AutomationMessageOutcome = "ack" | "retry";

export interface AutomationQueueMessageMeta {
	id?: string;
	attempts?: number;
}

/** Structural shape of a queue delivery (avoids coupling to generated types). */
export interface AutomationQueueMessage extends AutomationQueueMessageMeta {
	timestamp?: Date;
	body: unknown;
	ack: () => void;
	retry: (options?: { delaySeconds?: number }) => void;
}

const KNOWN_AUTOMATION_QUEUE_KINDS = [
	"commitment_wake",
	"commitment_wake_catchup",
	"agent_session_events",
	"gateway_change_record",
	"api_key_usage",
	"request_filing",
	"workspace_summary",
	"workspace_change",
	"skill_workflow",
	"tedi_turn",
] as const;

type KnownAutomationQueueKind = (typeof KNOWN_AUTOMATION_QUEUE_KINDS)[number];
type NormalizedQueueReceivedKind =
	| KnownAutomationQueueKind
	| "unknown"
	| "missing";

const KNOWN_QUEUE_KIND_SET: ReadonlySet<string> = new Set(
	KNOWN_AUTOMATION_QUEUE_KINDS,
);

const MIXED_VERSION_KIND_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

/** Normalize `body.kind` to a bounded allowlist (`unknown` / `missing` otherwise). */
export function normalizeReceivedQueueKind(
	body: unknown,
): NormalizedQueueReceivedKind {
	if (!body || typeof body !== "object" || Array.isArray(body))
		return "missing";
	if (!("kind" in body)) return "missing";
	const raw = (body as { kind?: unknown }).kind;
	if (raw === undefined || raw === null || raw === "") return "missing";
	if (typeof raw === "string" && KNOWN_QUEUE_KIND_SET.has(raw))
		return raw as KnownAutomationQueueKind;
	return "unknown";
}

export function isMixedVersionUnsupportedKind(body: unknown): boolean {
	if (!body || typeof body !== "object" || Array.isArray(body)) return false;
	if (!("kind" in body)) return false;
	const raw = (body as { kind?: unknown }).kind;
	return (
		typeof raw === "string" &&
		MIXED_VERSION_KIND_PATTERN.test(raw) &&
		!KNOWN_QUEUE_KIND_SET.has(raw)
	);
}
