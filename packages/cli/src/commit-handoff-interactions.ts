import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type CommitHandoff,
	parseHandoff,
	TRANSFER_SCHEMA,
} from "./commit-handoff-format";
import type { HandoffRoute } from "./commit-handoff-routes";
import type { ReadJson } from "./hooks/cli-json-read";
import { UUID } from "./hooks/hook-identifiers";
import { isObject, type JsonObject } from "./hooks/hook-json";

/** Each detail read is its own CLI process, so only a few run at once. */
const DETAIL_READS = 4;

const MANIFEST_FIELDS = [
	"version",
	"workItemId",
	"projectId",
	"repository",
	"sourceCommit",
	"sha256",
	"size",
	"parts",
	"checks",
] as const satisfies ReadonlyArray<keyof CommitHandoff>;

interface Transfer {
	manifest: CommitHandoff;
	partIds: string[];
	version: number;
	open: boolean;
}

export function handoffSelectors(
	route: Pick<HandoffRoute, "workspace" | "organization">,
): string[] {
	return ["--workspace", route.workspace, "--organization", route.organization];
}

export async function interactionInput(
	read: ReadJson,
	route: Pick<HandoffRoute, "workspace" | "organization">,
	input: Record<string, unknown>,
	verb = "interaction-create",
): Promise<Record<string, unknown>> {
	const dir = mkdtempSync(join(tmpdir(), "tedix-commit-upload-"));
	const path = join(dir, "input.json");
	try {
		writeFileSync(path, JSON.stringify(input), { mode: 0o600 });
		return await read(
			[
				...handoffSelectors(route),
				"work",
				verb,
				...(verb === "interaction-respond" ? ["--no-deliver"] : []),
				"--input",
				`@${path}`,
				"--json",
			],
			30_000,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** The checks every transfer must pass, whether listed or read in detail. */
function validateTransfer(
	request: unknown,
	route: HandoffRoute,
	requestId: string,
): Transfer {
	if (
		!UUID.test(requestId) ||
		!isObject(request) ||
		request.id !== requestId ||
		request.kind !== "handoff" ||
		typeof request.version !== "number" ||
		request.requestedFromType !== "external_agent" ||
		request.requestedFromId !== route.receiverId ||
		!isObject(request.metadata) ||
		request.metadata.schema !== TRANSFER_SCHEMA
	)
		throw new Error("Invalid commit handoff request");
	const manifest = parseHandoff(request.metadata.manifest);
	const partIds = request.metadata.partIds;
	if (
		request.workItemId !== manifest.workItemId ||
		manifest.repository !== route.repository ||
		manifest.projectId !== route.projectId ||
		!Array.isArray(partIds) ||
		partIds.length !== manifest.parts ||
		!partIds.every((id: unknown) => typeof id === "string" && UUID.test(id)) ||
		new Set(partIds).size !== partIds.length
	)
		throw new Error("Handoff repository, project or parts mismatch");
	return {
		manifest,
		partIds: partIds as string[],
		version: request.version,
		open: request.state === "open",
	};
}

/**
 * Whether a listed request leaves out a field `validateTransfer` needs. A field
 * that is present but wrong is a mismatch, not a reason to read again.
 */
function lacksTransferFields(request: JsonObject): boolean {
	const { manifest, partIds } = request.metadata;
	return (
		[request.kind, request.version, request.workItemId, partIds].includes(
			undefined,
		) ||
		manifest === undefined ||
		(isObject(manifest) &&
			MANIFEST_FIELDS.some((field) => manifest[field] === undefined))
	);
}

/** A fresh read of one transfer; accepting a transfer always starts here. */
export async function readTransfer(
	read: ReadJson,
	route: HandoffRoute,
	requestId: string,
): Promise<Transfer> {
	if (!UUID.test(requestId)) throw new Error("Invalid commit handoff request");
	const detail = await read(
		[
			...handoffSelectors(route),
			"work",
			"interaction-get",
			requestId,
			"--json",
		],
		30_000,
	);
	return validateTransfer(detail.request, route, requestId);
}

/** Open transfers for this receiver, for discovery only. */
export async function pendingHandoffs(
	read: ReadJson,
	route: HandoffRoute,
): Promise<Array<{ path: string; manifest: CommitHandoff }>> {
	// One entry per request ID in listing order; null still needs a detail read.
	const found = new Map<string, CommitHandoff | null>();
	let cursor: unknown;
	for (let page = 0; page < 10; page++) {
		const input = {
			projectId: route.projectId,
			kinds: ["handoff"],
			states: ["open"],
			limit: 100,
			...(cursor ? { cursor } : {}),
		};
		const result = await read(
			[
				...handoffSelectors(route),
				"work",
				"interaction-audit-list",
				"--input",
				JSON.stringify(input),
				"--json",
			],
			30_000,
		);
		if (!Array.isArray(result.data)) throw new Error("Invalid handoff inbox");
		for (const row of result.data) {
			if (!isObject(row) || !isObject(row.request)) continue;
			const request = row.request;
			if (
				request.requestedFromType !== "external_agent" ||
				request.requestedFromId !== route.receiverId ||
				!isObject(request.metadata) ||
				request.metadata.schema !== TRANSFER_SCHEMA
			)
				continue;
			const id = String(request.id);
			if (!lacksTransferFields(request))
				found.set(id, validateTransfer(request, route, id).manifest);
			else if (!found.has(id)) found.set(id, null);
		}
		if (!result.hasMore) return resolveManifests(read, route, found);
		if (!result.nextCursor) throw new Error("Incomplete handoff inbox cursor");
		cursor = result.nextCursor;
	}
	throw new Error("Handoff inbox exceeds ten pages; archive finished handoffs");
}

async function resolveManifests(
	read: ReadJson,
	route: HandoffRoute,
	found: Map<string, CommitHandoff | null>,
): Promise<Array<{ path: string; manifest: CommitHandoff }>> {
	const incomplete = [...found].filter(([, manifest]) => !manifest);
	for (let i = 0; i < incomplete.length; i += DETAIL_READS)
		await Promise.all(
			incomplete.slice(i, i + DETAIL_READS).map(async ([id]) => {
				found.set(id, (await readTransfer(read, route, id)).manifest);
			}),
		);
	return [...found].flatMap(([path, manifest]) =>
		manifest ? [{ path, manifest }] : [],
	);
}
