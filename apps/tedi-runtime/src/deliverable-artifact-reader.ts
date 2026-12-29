import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import {
	normalizePortablePath,
	normalizePortablePrefix,
} from "./portable-path";
import type { TediArtifact } from "@tedix/api-contract/schemas/cognitive-runtime";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import type { PlatformClient } from "./brain/platform-client";
import { tool, type ToolSet } from "ai";
import * as z from "zod";

const MAX_TEXT_CHARS = 200_000;
const DELIVERABLE_STORE_PREFIX = "artifacts/";
/** UTF-8 encodes a code point in at most four bytes, so this many bytes cover `maxChars` characters. */
const MAX_UTF8_BYTES_PER_CHAR = 4;
/** Above this size the full body is not read just to compute its digest. */
const MAX_HASHED_BODY_BYTES = 8 * 1024 * 1024;

export interface BoundedObjectRead {
	text: string;
	/** Full object size in bytes, even when only a prefix was read. */
	size: number;
	/** False when `text` decodes only a prefix of the object. */
	complete: boolean;
	/** Digest of the whole object, or null when not requested or above the cap. */
	sha256: string | null;
	httpMetadata: R2HTTPMetadata | null;
	customMetadata: Record<string, string> | null;
}

/**
 * Read at most `maxChars * MAX_UTF8_BYTES_PER_CHAR` bytes of an object. The
 * bytes beyond that never enter Durable Object memory.
 */
export async function readBoundedObject(
	bucket: R2Bucket,
	key: string,
	maxChars: number,
	options: { digest: boolean },
): Promise<BoundedObjectRead | null> {
	const object = await bucket.get(key, {
		range: { offset: 0, length: maxChars * MAX_UTF8_BYTES_PER_CHAR },
	});
	if (!object) return null;
	const prefix = new Uint8Array(await object.arrayBuffer());
	const size = object.size ?? prefix.byteLength;
	const complete = prefix.byteLength >= size;
	let sha256: string | null = null;
	if (options.digest && complete) {
		sha256 = await sha256Hex(prefix);
	} else if (options.digest && size <= MAX_HASHED_BODY_BYTES) {
		const whole = await bucket.get(key);
		if (whole) {
			sha256 = await sha256Hex(new Uint8Array(await whole.arrayBuffer()));
		}
	}
	return {
		text: new TextDecoder().decode(prefix),
		size,
		complete,
		sha256,
		httpMetadata: object.httpMetadata ?? null,
		customMetadata: object.customMetadata ?? null,
	};
}

export interface DeliverableArtifactReaderDependencies {
	bucket: R2Bucket;
	bucketName: string;
	ensureIdentity(): Promise<void>;
	getTediId(): string | null | undefined;
	/** The conversation the tool answers in; other people's chats stay closed. */
	forConversationId: string;
	getPlatformClient(): Promise<Pick<
		PlatformClient,
		"getArtifact" | "listArtifacts"
	> | null>;
}

/** Where the artifact that holds this object is recorded. */
function recordedUri(bucketName: string, root: string, path: string): string {
	const bundle = /^deliverable\/bundle\/[^/]+\//.exec(path)?.[0];
	return `r2://${bucketName}/${root}${bundle ?? path}`;
}

/** Of these stored files, the ones this conversation may read. */
async function readablePaths(
	deps: DeliverableArtifactReaderDependencies,
	root: string,
	paths: string[],
): Promise<Set<string>> {
	if (!paths.length) return new Set();
	const platform = await deps.getPlatformClient();
	if (!platform) return new Set();
	const uris = paths.map((path) => recordedUri(deps.bucketName, root, path));
	const { artifacts } = await platform.listArtifacts({
		uris: [...new Set(uris)],
		forConversationId: deps.forConversationId,
		limit: 500,
	});
	const open = new Set(artifacts.map((artifact) => artifact.uri));
	return new Set(paths.filter((_, index) => open.has(uris[index]!)));
}

function artifactObjectKey(
	artifact: TediArtifact,
	bucketName: string,
): string | null {
	if (!artifact.tediId || typeof artifact.uri !== "string") return null;
	const uriPrefix = `r2://${bucketName}/`;
	if (!artifact.uri.startsWith(uriPrefix)) return null;
	const key = artifact.uri.slice(uriPrefix.length);
	const segments = key.split("/");
	if (
		segments.some((segment) => !segment || segment === "." || segment === "..")
	) {
		return null;
	}
	const isDeliverable =
		segments[0] === artifact.tediId && segments[1] === "artifacts";
	const isDirectWorkstationArtifact =
		segments[0] === "tedis" &&
		segments[1] === artifact.tediId &&
		segments[2] === "workstations";
	const isOrganizationWorkstationArtifact =
		segments[0] === "orgs" &&
		Boolean(segments[1]) &&
		segments[2] === "tedis" &&
		segments[3] === artifact.tediId &&
		segments[4] === "workstations";
	if (
		!isDeliverable &&
		!isDirectWorkstationArtifact &&
		!isOrganizationWorkstationArtifact
	) {
		return null;
	}
	return key;
}

async function listDeliverables(
	deps: DeliverableArtifactReaderDependencies,
	input: { prefix?: string; limit?: number; cursor?: string },
): Promise<Record<string, unknown>> {
	await deps.ensureIdentity();
	const tediId = deps.getTediId();
	if (!tediId) return { ok: false, error: "Tedi identity is not resolved" };
	const prefix = normalizePortablePrefix(input.prefix);
	if (prefix === null) {
		return { ok: false, error: "prefix must be a safe object path" };
	}
	const limit = Math.min(500, Math.max(1, Math.floor(input.limit ?? 100)));
	const root = `${tediId}/${DELIVERABLE_STORE_PREFIX}`;
	const result = await deps.bucket.list({
		prefix: `${root}${prefix}`,
		limit,
		...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
	});
	const readable = await readablePaths(
		deps,
		root,
		result.objects.map((object) => object.key.slice(root.length)),
	);
	return {
		ok: true,
		prefix,
		root,
		objects: result.objects
			.map((object) => ({
				path: object.key.slice(root.length),
				size: object.size,
				uploaded: object.uploaded?.toISOString?.() ?? null,
			}))
			.filter((object) => readable.has(object.path)),
		truncated: result.truncated,
		cursor: result.truncated ? result.cursor : null,
	};
}

async function readDeliverablePath(
	deps: DeliverableArtifactReaderDependencies,
	input: { path?: string; maxChars?: number },
): Promise<Record<string, unknown>> {
	await deps.ensureIdentity();
	const tediId = deps.getTediId();
	if (!tediId) return { ok: false, error: "Tedi identity is not resolved" };
	const path = normalizePortablePath(input.path);
	if (!path) return { ok: false, error: "path must be a safe object path" };
	const root = `${tediId}/${DELIVERABLE_STORE_PREFIX}`;
	const key = `${root}${path}`;
	if (!(await readablePaths(deps, root, [path])).has(path))
		return { ok: false, error: "not_found", key };
	const maxChars = Math.min(
		MAX_TEXT_CHARS,
		Math.max(1, Math.floor(input.maxChars ?? MAX_TEXT_CHARS)),
	);
	const read = await readBoundedObject(deps.bucket, key, maxChars, {
		digest: false,
	});
	if (!read) return { ok: false, error: "not_found", key };
	return {
		ok: true,
		key,
		content: read.text.slice(0, maxChars),
		chars: read.text.length,
		truncated: !read.complete || read.text.length > maxChars,
		httpMetadata: read.httpMetadata,
		customMetadata: read.customMetadata,
	};
}

export async function readDeliverableArtifact(
	deps: DeliverableArtifactReaderDependencies,
	input: { artifactId?: string; maxChars?: number },
): Promise<Record<string, unknown>> {
	await deps.ensureIdentity();
	const tediId = deps.getTediId();
	if (!tediId) return { ok: false, error: "Tedi identity is not resolved" };
	if (typeof input.artifactId !== "string" || !input.artifactId.trim()) {
		return { ok: false, error: "artifactId is required" };
	}
	const platform = await deps.getPlatformClient();
	if (!platform) return { ok: false, error: "platform client unavailable" };

	let artifact: TediArtifact;
	try {
		({ artifact } = await platform.getArtifact({
			artifactId: input.artifactId.trim(),
			forConversationId: deps.forConversationId,
		}));
	} catch (error) {
		return {
			ok: false,
			error: "artifact_lookup_failed",
			detail: error instanceof Error ? error.message : String(error),
		};
	}
	return readRecordedArtifactBody(deps, artifact, input.maxChars);
}

/** Read one ledger-recorded artifact's R2 body, bounded by {@link MAX_TEXT_CHARS}. */
async function readRecordedArtifactBody(
	deps: DeliverableArtifactReaderDependencies,
	artifact: TediArtifact,
	requestedMaxChars: number | undefined,
): Promise<Record<string, unknown>> {
	const key = artifactObjectKey(artifact, deps.bucketName);
	if (!key) {
		return {
			ok: false,
			error: "artifact_content_unavailable",
			artifactId: artifact.id,
		};
	}
	const maxChars = Math.min(
		MAX_TEXT_CHARS,
		Math.max(1, Math.floor(requestedMaxChars ?? MAX_TEXT_CHARS)),
	);
	const read = await readBoundedObject(deps.bucket, key, maxChars, {
		digest: true,
	});
	if (!read) {
		return {
			ok: false,
			error: "artifact_content_not_found",
			artifactId: artifact.id,
		};
	}
	return {
		ok: true,
		artifactId: artifact.id,
		name: artifact.name,
		mimeType: artifact.mimeType ?? null,
		content: wrapUntrustedInput(read.text.slice(0, maxChars), "artifact"),
		chars: read.text.length,
		truncated: !read.complete || read.text.length > maxChars,
		sha256: read.sha256,
		byteLength: read.size,
	};
}

const UUID_PATTERN =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function looksLikeArtifactId(ref: string): boolean {
	return ref.includes(":artifact:") || UUID_PATTERN.test(ref);
}

/**
 * Resolve a run artifact the ledger recorded — by its exact recorded `name`
 * (`workstation_process/<id>/stdout.log`, `deliverable/report.md`) or by its
 * artifact id — and read its R2 body. Returns `null` when the ledger holds no
 * such artifact, so the caller can fall back to another store (the tedi's git
 * Artifacts repo). The lookup is the `tedi_artifacts` index `artifact.created`
 * already populates; no second index is kept.
 */
export async function readRecordedArtifact(
	deps: DeliverableArtifactReaderDependencies,
	input: { ref: string; maxChars?: number },
): Promise<Record<string, unknown> | null> {
	const ref = input.ref.trim();
	if (!ref) return null;
	const platform = await deps.getPlatformClient();
	if (!platform) return null;
	let artifact: TediArtifact | null = null;
	try {
		const { artifacts } = await platform.listArtifacts({
			name: ref,
			forConversationId: deps.forConversationId,
			limit: 20,
		});
		// Newest first (the route orders by createdAt desc); the exact-name
		// filter also verifies that the returned artifact matches the requested name.
		artifact = artifacts.find((candidate) => candidate.name === ref) ?? null;
	} catch (error) {
		console.warn("[deliverable-artifact-reader] artifact name lookup failed", {
			exception: exceptionTopology(error),
		});
	}
	// Recorded ids are `<runId>:artifact:<subKind>:...` or server UUIDs; a repo
	// path is neither, so it skips the id round-trip and falls through.
	if (!artifact && looksLikeArtifactId(ref)) {
		try {
			({ artifact } = await platform.getArtifact({
				artifactId: ref,
				forConversationId: deps.forConversationId,
			}));
		} catch {
			artifact = null;
		}
	}
	if (!artifact) return null;
	return {
		source: "artifact_ledger",
		...(await readRecordedArtifactBody(deps, artifact, input.maxChars)),
	};
}

export function createDeliverableArtifactTools(
	deps: DeliverableArtifactReaderDependencies,
): ToolSet {
	return {
		deliverable_list: tool({
			description:
				"List your finished deliverable artifacts (the things record_artifact published), e.g. prefix 'deliverable/' for reports and 'turn_summary/' for per-turn records. Use this to find work you or a previous run already produced BEFORE redoing it.",
			inputSchema: z.object({
				prefix: z.string().optional(),
				limit: z.number().int().positive().max(500).optional(),
				cursor: z
					.string()
					.min(1)
					.optional()
					.describe(
						"Opaque cursor from a truncated listing; reuse the same prefix.",
					),
			}),
			execute: async (input) => listDeliverables(deps, input),
		}),
		deliverable_read_text: tool({
			description:
				"Read back one of your own published deliverables as UTF-8 text, e.g. path 'deliverable/quarterly-plan.md'. This is how you recover prior work instead of starting cold — record_artifact writes here, and object_store_read_text does NOT reach it.",
			inputSchema: z.object({
				path: z.string().min(1),
				maxChars: z.number().int().positive().max(MAX_TEXT_CHARS).optional(),
			}),
			execute: async (input) => readDeliverablePath(deps, input),
		}),
		deliverable_read_artifact: tool({
			description:
				"Read the UTF-8 body of a durable artifact by artifactId. The tenant-scoped artifact ledger resolves the owning tedi and R2 object, allowing an assigned independent reviewer to inspect same-organization evidence without constructing a storage path.",
			inputSchema: z.object({
				artifactId: z.string().min(1),
				maxChars: z.number().int().positive().max(MAX_TEXT_CHARS).optional(),
			}),
			execute: async (input) => readDeliverableArtifact(deps, input),
		}),
	};
}
