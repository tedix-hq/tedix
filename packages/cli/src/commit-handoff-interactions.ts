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
import { isObject } from "./hooks/hook-json";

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

export async function readTransfer(
	read: ReadJson,
	route: HandoffRoute,
	requestId: string,
): Promise<{
	manifest: CommitHandoff;
	partIds: string[];
	version: number;
	open: boolean;
}> {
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
	const request = detail.request;
	if (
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

export async function pendingHandoffs(
	read: ReadJson,
	route: HandoffRoute,
): Promise<Array<{ path: string; manifest: CommitHandoff }>> {
	const rows: Array<{ path: string; manifest: CommitHandoff }> = [];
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
			const { manifest } = await readTransfer(read, route, String(request.id));
			rows.push({ path: String(request.id), manifest });
		}
		if (!result.hasMore) return rows;
		if (!result.nextCursor) throw new Error("Incomplete handoff inbox cursor");
		cursor = result.nextCursor;
	}
	throw new Error("Handoff inbox exceeds ten pages; archive finished handoffs");
}
