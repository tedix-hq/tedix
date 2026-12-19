import type { RecordArtifactInput } from "@tedix/api-contract/schemas/cognitive-runtime-artifacts";
import type { HttpPlatformClient } from "./brain/platform-client";
import { logTediPersistenceFailure } from "./persistence-failure-log";

/** Allowed `kind` values for a deliverable, mirroring TediArtifactKindSchema. */
const DELIVERABLE_ARTIFACT_KINDS: ReadonlySet<string> = new Set([
	"file",
	"image",
	"document",
	"spreadsheet",
	"presentation",
	"widget",
	"log",
	"link",
	"other",
]);

function isDeliverableArtifactKind(
	value: string,
): value is RecordArtifactInput["kind"] {
	return DELIVERABLE_ARTIFACT_KINDS.has(value);
}

function sanitizeDeliverableName(name: string): string {
	const base = name.split(/[\\/]/).pop() ?? name;
	const cleaned = base
		.trim()
		.replace(/[^A-Za-z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return cleaned.slice(0, 120) || "deliverable";
}

export interface DeliverableArtifactInput {
	platform: HttpPlatformClient;
	tediId: string;
	conversationId?: string;
	runId?: string;
	/** Logical file name, e.g. "dyson-price-report.md". */
	name: string;
	/** UTF-8 text body of the deliverable. */
	content: string;
	/** Defaults to "text/markdown; charset=utf-8". */
	mimeType?: string;
	/** TediArtifact kind; defaults to "document". */
	kind?: string;
	/** Optional human description stored in metadata. */
	description?: string;
}

export interface DeliverableArtifactResult {
	ok: boolean;
	artifactId?: string;
	name?: string;
	uri?: string;
	sizeBytes?: number;
	error?: string;
}

/**
 * Persist a UTF-8 deliverable as an artifact that Home and Tedix OS can open.
 * The platform emits `artifact.created` so the parent run can link to it.
 * Retry writes reuse the same v2 ID for the run and sanitized name, distinct
 * from legacy URI-only claims.
 */
export async function recordDeliverableArtifact(
	opts: DeliverableArtifactInput,
): Promise<DeliverableArtifactResult> {
	const { platform, tediId, conversationId, runId, content } = opts;
	const safeName = sanitizeDeliverableName(opts.name);
	const kind =
		opts.kind && isDeliverableArtifactKind(opts.kind) ? opts.kind : "document";
	const mimeType = opts.mimeType?.trim() || "text/markdown; charset=utf-8";
	const artifactId = `${runId ?? tediId}:artifact:v2:deliverable:${safeName}`;
	const sizeBytes = new TextEncoder().encode(content).byteLength;

	const input: RecordArtifactInput = {
		id: artifactId,
		tediId,
		...(conversationId ? { conversationId } : {}),
		...(runId ? { runId } : {}),
		kind,
		name: safeName,
		mimeType,
		sizeBytes,
		content,
		accessClassification: "runtime_private",
		metadata: {
			subKind: "deliverable",
			producer: "tedi-tool",
			...(opts.description ? { description: opts.description } : {}),
		},
	};

	try {
		const recorded = await platform.recordArtifact(input);
		const artifact =
			recorded && typeof recorded === "object" && "artifact" in recorded
				? (recorded.artifact as Record<string, unknown> | null)
				: null;
		const uri = typeof artifact?.uri === "string" ? artifact.uri : undefined;
		return { ok: true, artifactId, name: safeName, uri, sizeBytes };
	} catch (err) {
		logTediPersistenceFailure("tedi.artifact.deliverable_record_failed", err);
		return {
			ok: false,
			error: "artifact_record_failed",
		};
	}
}
