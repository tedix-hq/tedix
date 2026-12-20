import {
	createOsOutput,
	getOsOutput,
	listOsOutputs,
} from "@tedix/db/queries/durable-sqlite/os-outputs";
import {
	createOsOutputRevision,
	getOsOutputRevision,
	getOsOutputRevisionByNumber,
	replaceOsOutputRevisionBody,
} from "@tedix/db/queries/durable-sqlite/os-output-revisions";
import { migrateSheetBlocks } from "@tedix/workspace-feed/sheet-block-migration";
import { canonicalizeStoredOutputBody } from "@tedix/workspace-feed/output-body";
import {
	canonicalizeOutputContent,
	canonicalizeStoredOutputContent,
} from "@tedix/api-contract/utils/os-output-content";
import {
	sheetBlockManifest,
	type SheetBlockManifest,
} from "@tedix/workspace-feed/sheet-block-manifest";
import { storeSheetBlocks } from "@tedix/workspace-feed/sheet-block-store";
import { readSheetBlocks } from "@tedix/workspace-feed/sheet-blocks";
import { getOsWorkspaceResource } from "@tedix/db/queries/os-workspaces/resources";
import type {
	OsOutputRevisionRow,
	OsOutputRow,
} from "@tedix/db/tenant-store/outputs-schema";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import {
	OsOutputContentInputSchema,
	OsOutputContentSchema,
	type OsOutputContent,
	type OsOutputContentInput,
} from "@tedix/api-contract/schemas/os-output-content";
import { OsDerivedAccessEnvelopeSchema } from "@tedix/api-contract/schemas/os-collaboration";
import type { OutputDetail, OutputSummary } from "./data-port";
import {
	WORKSPACE_FILE_EXTRACT_MAX_BYTES,
	WorkspaceFileTextSchema,
	decodeTextFile,
	officeFileText,
	plainFileText,
	workspaceFileTextKey,
	workspaceFileTextFormat,
	type WorkspaceFileText,
} from "@tedix/api-contract/utils/workspace-file-text";
import { workspaceFileKey } from "@tedix/api-contract/schemas/workspace-files";
import { readOfficeFile } from "@tedix/api-contract/utils/office-file-read";
import { workspaceUploadManifest } from "./attachments";
import { fencedOutputBodyBucket } from "./output-storage-fence";
import type { TenantDataPortDeps } from "./data-port-tenant";

interface OutputHost {
	deps: Pick<
		TenantDataPortDeps,
		| "actorKind"
		| "agentTurnId"
		| "assertWorkspaceAuthority"
		| "bucket"
		| "commitOutput"
		| "notifyOutputRevision"
		| "organizationId"
		| "tenant"
		| "workspaceFiles"
		| "workspaceId"
	>;
	scope: Pick<TenantDataPortDeps, "organizationId" | "workspaceId">;
}

export type OutputBodyBucket = Pick<R2Bucket, "get" | "put">;

/** Same key the core API writes, so one body serves both planes. */
export function outputRevisionBodyKey(organizationId: string, sha256: string) {
	if (
		!organizationId ||
		/[/\\]/.test(organizationId) ||
		[...organizationId].some((c) => c.charCodeAt(0) < 0x20)
	)
		throw new Error("Invalid output body organization");
	if (!/^[a-f0-9]{64}$/.test(sha256))
		throw new Error("Invalid output body digest");
	return `os-output-revisions/v1/${organizationId}/${sha256}.gz`;
}

export async function storeOutputBody(
	bucket: OutputBodyBucket,
	organizationId: string,
	content: string,
	previous?: SheetBlockManifest,
) {
	bucket = fencedOutputBodyBucket(bucket, organizationId);
	let parsed;
	try {
		parsed = JSON.parse(content);
	} catch {
		/* Plain text bodies remain valid. */
	}
	const { canonical, content: canonicalContent } =
		canonicalizeStoredOutputContent(parsed);
	if (canonical) {
		parsed = canonicalContent;
		content = JSON.stringify(canonicalContent);
	}
	if (parsed?.kind === "sheet")
		content = JSON.stringify(
			await storeSheetBlocks(bucket, organizationId, parsed, previous),
		);
	const bytes = new TextEncoder().encode(content);
	const contentSha256 = await sha256Hex(bytes);
	const bodyR2Key = outputRevisionBodyKey(organizationId, contentSha256);
	const compressed = await new Response(
		new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip")),
	).arrayBuffer();
	await bucket.put(bodyR2Key, compressed);
	return { contentSha256, contentBytes: bytes.byteLength, bodyR2Key };
}

export async function readStoredBody(
	bucket: OutputBodyBucket,
	row: OsOutputRevisionRow,
): Promise<string> {
	if (row.content) return row.content;
	if (!row.bodyR2Key || !row.contentSha256)
		throw new Error("Output revision body is unavailable");
	if (
		row.bodyR2Key !==
		outputRevisionBodyKey(row.organizationId, row.contentSha256)
	)
		throw new Error(
			"Output revision body key does not match its organization and digest",
		);
	const object = await bucket.get(row.bodyR2Key);
	if (!object) throw new Error("Output revision body object is missing");
	const bytes = await new Response(
		new Blob([await object.arrayBuffer()])
			.stream()
			.pipeThrough(new DecompressionStream("gzip")),
	).arrayBuffer();
	if ((await sha256Hex(bytes)) !== row.contentSha256)
		throw new Error("Output revision body digest mismatch");
	if (row.contentBytes != null && bytes.byteLength !== row.contentBytes)
		throw new Error("Output revision body length mismatch");
	return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
		bytes,
	);
}

export async function readOutputBody(
	bucket: OutputBodyBucket,
	row: OsOutputRevisionRow,
	storedContent?: string,
): Promise<string> {
	const started = performance.now();
	const content = storedContent ?? (await readStoredBody(bucket, row));
	const manifest = sheetBlockManifest(content);
	if (!manifest) return content;
	const storageMs = Math.round(performance.now() - started);
	console.info({
		event: "os_output_sheet_body_read_start",
		outputId: row.outputId,
		revisionId: row.id,
		storageMs,
	});
	const body = JSON.stringify(
		await readSheetBlocks(bucket, row.organizationId, manifest),
	);
	console.info({
		event: "os_output_sheet_body_read",
		outputId: row.outputId,
		revisionId: row.id,
		storageMs,
		totalMs: Math.round(performance.now() - started),
	});
	return body;
}

export async function locateOutput(
	host: Pick<OutputHost, "scope"> & {
		deps: Pick<
			TenantDataPortDeps,
			"assertWorkspaceAuthority" | "tenant" | "workspaceId"
		>;
	},
	outputId: string,
) {
	const params = { ...host.scope, outputId };
	await host.deps.assertWorkspaceAuthority();
	const row = await getOsOutput(host.deps.tenant, {
		...params,
		hideRemovedFile: true,
	});
	if (!row || row.workspaceId !== host.deps.workspaceId) return null;
	const revision = row.currentRevisionId
		? await getOsOutputRevision(host.deps.tenant, {
				...host.scope,
				revisionId: row.currentRevisionId,
			})
		: undefined;
	if (revision && revision.outputId !== row.id) return null;
	return { row, revision };
}

function outputSummary(
	row: OsOutputRow,
	revision?: OsOutputRevisionRow,
): OutputSummary {
	return {
		id: row.id,
		kind: row.kind,
		title: row.title,
		status: row.status,
		revision: revision?.revision ?? 0,
		revisionId: row.currentRevisionId,
		updatedAt: row.updatedAt,
	};
}

export function canReadOutput(
	revision: OsOutputRevisionRow | undefined,
): boolean {
	if (!revision?.accessEnvelope) return false;
	let envelope: unknown;
	try {
		envelope = JSON.parse(revision.accessEnvelope);
	} catch {
		return false;
	}
	const parsed = OsDerivedAccessEnvelopeSchema.safeParse(envelope);
	// This port has no provider credential authority. Derived sources require
	// the API's source checks before their content can be released.
	return parsed.success && parsed.data.sources.length === 0;
}

export async function readFileText(
	host: OutputHost,
	file: {
		workspaceId: string;
		resourceId: string;
		chatOnly?: true;
	},
): Promise<WorkspaceFileText | null> {
	if (file.workspaceId !== host.deps.workspaceId) return null;
	const manifest = await workspaceUploadManifest(
		host.deps.workspaceFiles,
		host.scope,
		file,
	);
	const format =
		manifest && workspaceFileTextFormat(manifest.filename, manifest.mimeType);
	if (manifest && (format === "text" || format === "csv")) {
		// Chat references are authorized by the turn. Workspace references
		// must also name an active published file, including saved chat files.
		if (file.chatOnly) {
			if (!manifest.chatOnly || !manifest.chatReady || !manifest.mimeValidated)
				return null;
		} else {
			const resource = await getOsWorkspaceResource(host.deps.tenant, {
				...host.scope,
				resourceId: file.resourceId,
			});
			if (
				resource?.status !== "active" ||
				resource.providerId !== "tedix" ||
				resource.resourceType !== "file" ||
				resource.providerResourceId !== file.resourceId
			)
				return null;
		}
		if (manifest.size > WORKSPACE_FILE_EXTRACT_MAX_BYTES)
			return { status: "too_large", text: "" };
		const original = await host.deps.workspaceFiles.get(
			workspaceFileKey(
				host.deps.organizationId,
				file.workspaceId,
				file.resourceId,
			),
		);
		if (!original || original.size !== manifest.size)
			return { status: "failed", text: "" };
		const bytes = new Uint8Array(await original.arrayBuffer());
		if (format === "csv")
			return {
				status: "text",
				text: officeFileText(await readOfficeFile(bytes, format)),
			};
		const text = decodeTextFile(bytes);
		return text === null
			? { status: "unsupported", text: "" }
			: { status: "text", text: plainFileText(text) };
	}
	const object = await host.deps.bucket.get(
		workspaceFileTextKey(
			host.deps.organizationId,
			file.workspaceId,
			file.resourceId,
			file.chatOnly,
		),
	);
	if (!object) return null;
	const parsed = WorkspaceFileTextSchema.safeParse(await object.json());
	return parsed.success ? parsed.data : null;
}

export async function listOutputs(
	host: OutputHost,
	options?: {
		kind?: OutputSummary["kind"];
		status?: OutputSummary["status"];
	},
): Promise<OutputSummary[]> {
	const viewer = { userIds: [], workspaceIds: [host.deps.workspaceId] };
	await host.deps.assertWorkspaceAuthority();
	const owned = await listOsOutputs(
		host.deps.tenant,
		host.deps.organizationId,
		viewer,
		{ workspaceId: host.deps.workspaceId, ...options, limit: 500 },
	);
	const ids = new Set(owned.map((row) => row.id));
	const rows = await Promise.all([...ids].map((id) => locateOutput(host, id)));
	return rows
		.filter(
			(value) =>
				value &&
				canReadOutput(value.revision) &&
				(!options?.kind || value.row.kind === options.kind) &&
				(!options?.status || value.row.status === options.status),
		)
		.map((value) => outputSummary(value!.row, value!.revision))
		.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function getOutput(
	host: OutputHost,
	outputId: string,
): Promise<OutputDetail | null> {
	const started = performance.now();
	const located = await locateOutput(host, outputId);
	if (!located) return null;
	const { row, revision } = located;
	if (!revision || !canReadOutput(revision)) return null;
	const summary = outputSummary(row, revision);
	const lookupMs = Math.round(performance.now() - started);
	let storedContent = await readStoredBody(host.deps.bucket, revision);
	const migrated = await migrateSheetBlocks(
		host.deps.bucket,
		host.deps.organizationId,
		storedContent,
	);
	if (migrated) storedContent = JSON.stringify(migrated);
	const canonical = revision.contentSha256
		? await canonicalizeStoredOutputBody(
				host.deps.bucket,
				host.deps.organizationId,
				storedContent,
			)
		: null;
	if (migrated || canonical) {
		if (!revision.contentSha256)
			throw new Error("Sheet migration requires a verified revision body");
		if (canonical) storedContent = canonical;
		const stored = await storeOutputBody(
			host.deps.bucket,
			host.deps.organizationId,
			storedContent,
		);
		const changed = await host.deps.commitOutput(outputId, () =>
			replaceOsOutputRevisionBody(host.deps.tenant, {
				organizationId: host.deps.organizationId,
				revisionId: revision.id,
				previousSha256: revision.contentSha256!,
				...stored,
			}),
		);
		if (!changed) {
			const current = await getOsOutputRevision(host.deps.tenant, {
				...host.scope,
				revisionId: revision.id,
			});
			if (current?.contentSha256 !== stored.contentSha256)
				throw new Error("Revision changed during migration; reopen the file");
		}
	}
	const body = await readOutputBody(host.deps.bucket, revision, storedContent);
	// Unverified bodies cannot be rebodied without a digest to CAS on;
	// canonicalization still applies to what the read serves.
	const { content: served } = canonicalizeStoredOutputContent(JSON.parse(body));
	const result = {
		...summary,
		content: OsOutputContentSchema.parse(served),
	};
	if (row.kind === "sheet")
		console.info({
			event: "os_output_sheet_app_read",
			outputId,
			revisionId: revision.id,
			lookupMs,
			totalMs: Math.round(performance.now() - started),
		});
	return result;
}

/** Read the pinned base without migrating or rewriting it during preview. */
export async function readStagedOutputBase(
	host: OutputHost,
	outputId: string,
	baseRevision: number,
): Promise<OsOutputContent | null> {
	const located = await locateOutput(host, outputId);
	if (!located?.revision || !canReadOutput(located.revision)) return null;
	const base =
		located.revision.revision === baseRevision
			? located.revision
			: await getOsOutputRevisionByNumber(host.deps.tenant, {
					organizationId: host.deps.organizationId,
					outputId,
					revision: baseRevision,
				});
	if (!base || !canReadOutput(base)) return null;
	const body = await readOutputBody(host.deps.bucket, base);
	const content = OsOutputContentSchema.parse(
		canonicalizeStoredOutputContent(JSON.parse(body)).content,
	);
	// A save or move during the body read may have changed access.
	const current = await locateOutput(host, outputId);
	return canReadOutput(current?.revision) ? content : null;
}

export async function createOutput(
	host: OutputHost,
	input: {
		title: string;
		content: OsOutputContentInput;
		actorId: string;
	},
): Promise<OutputDetail> {
	await host.deps.assertWorkspaceAuthority();
	const content = canonicalizeOutputContent(
		OsOutputContentInputSchema.parse(input.content),
	);
	const body = JSON.stringify(content);
	const stored = await storeOutputBody(
		host.deps.bucket,
		host.deps.organizationId,
		body,
	);
	const outputId = crypto.randomUUID();
	const revisionId = crypto.randomUUID();
	const now = new Date().toISOString();
	const created = await host.deps.commitOutput(outputId, () =>
		createOsOutput(
			host.deps.tenant,
			{
				id: outputId,
				organizationId: host.deps.organizationId,
				workspaceId: host.deps.workspaceId,
				kind: content.kind,
				title: input.title,
				status: "active",
				currentRevisionId: revisionId,
				createdByKind: host.deps.actorKind,
				createdById: input.actorId,
				createdAt: now,
				updatedAt: now,
			},
			{
				id: revisionId,
				organizationId: host.deps.organizationId,
				outputId,
				revision: 1,
				content: "",
				accessEnvelope: JSON.stringify({ version: 1, sources: [] }),
				createdByKind: host.deps.actorKind,
				createdById: input.actorId,
				createdAt: now,
				agentTurnId: host.deps.agentTurnId ?? null,
				...stored,
			},
		),
	);
	return { ...outputSummary(created.output, created.revision), content };
}

export async function reviseOutput(
	host: OutputHost,
	input: {
		outputId: string;
		content: OsOutputContentInput;
		expectedRevision: number;
		actorId: string;
		note?: string;
	},
): Promise<OutputDetail> {
	const existing = await getOutput(host, input.outputId);
	if (!existing) throw new Error("Output not found");
	const content = canonicalizeOutputContent(
		OsOutputContentInputSchema.parse(input.content),
	);
	if (content.kind !== existing.kind)
		throw new Error(
			`Output is a ${existing.kind}; a ${content.kind} body cannot revise it`,
		);
	let previous: SheetBlockManifest | undefined;
	if (content.kind === "sheet") {
		const located = await locateOutput(host, input.outputId);
		if (located?.revision)
			previous =
				sheetBlockManifest(
					await readStoredBody(host.deps.bucket, located.revision),
				) ?? undefined;
	}
	const stored = await storeOutputBody(
		host.deps.bucket,
		host.deps.organizationId,
		JSON.stringify(content),
		previous,
	);
	const params = {
		id: crypto.randomUUID(),
		organizationId: host.deps.organizationId,
		outputId: input.outputId,
		...stored,
		content: "",
		accessEnvelope: JSON.stringify({ version: 1, sources: [] }),
		note: input.note ?? null,
		createdByKind: host.deps.actorKind,
		createdById: input.actorId,
		expectedRevision: input.expectedRevision,
		agentTurnId: host.deps.agentTurnId,
	};
	const result = await host.deps.commitOutput(input.outputId, () =>
		createOsOutputRevision(host.deps.tenant, params),
	);
	if (!result.ok) throw new Error(`Revise failed: ${result.reason}`);
	if (result.revision.revision !== existing.revision)
		await host.deps.notifyOutputRevision({
			outputId: input.outputId,
			revisionId: result.revision.id,
			revision: result.revision.revision,
		});
	return {
		...existing,
		content,
		revision: result.revision.revision,
		revisionId: result.revision.id,
		updatedAt:
			result.revision.revision === existing.revision
				? existing.updatedAt
				: result.revision.createdAt,
	};
}
