import {
	DomainSchema,
	RecentMemoryRevisionsInputSchema,
	RecentMemoryRevisionsOutputSchema,
	MemoryHealthFindingsSchema,
	type MemoryHealthFinding,
	type MemoryHealthFindings,
} from "@tedix/api-contract/schemas/memory-graph";
import { MemoryExportBundleSchema } from "@tedix/api-contract/schemas/memory-revision";
import {
	MemoryImportInputSchema,
	MemoryImportOutputSchema,
} from "@tedix/api-contract/schemas/memory-import";
import { open, readFile } from "node:fs/promises";
import * as z from "zod";
import {
	innerFailureMessage,
	resolveCodeResult,
	truncationErrorMessage,
} from "./code-result";
import {
	callGatewayTool,
	type GatewayProjectionClient,
} from "./gateway-projection";
import { parseServerResponse } from "./server-response";
import { stripControlChars } from "./terminal";
import type { NativeToolContext } from "./work";
import { callConfiguredNativeTool } from "./work-native";

const DomainsSchema = z.object({ domains: z.array(DomainSchema) });
const SimilarDecisionsSchema = z.looseObject({
	decisions: z.array(
		z.looseObject({
			decisionId: z.string(),
			action: z.string(),
			outcomeStatus: z.string(),
		}),
	),
	meta: z.looseObject({ degraded: z.boolean() }).optional(),
});

export function memoryUsage(): string {
	return `tedix memory domains [--json]
tedix memory health [--json]
tedix memory revisions [--limit <1–100>] [--json]
tedix memory expertise "<topic>" [--json]
tedix memory similar <decision-id> [--json]
tedix memory export (--workspace <id> | --tedi <id-or-slug>) -o <file>
tedix memory import <file> (--workspace <id> | --tedi <slug>) [--json]

domains lists the organization's memory domains.
health shows the findings from Brain, including counts and sample facts.
revisions lists recorded organization memory changes, newest first (default limit 20).
expertise finds people and tedis who may know about a topic and shows why they matched.
similar lists past decisions that share evidence with the given decision, with their outcomes.
export saves a workspace's or a tedi's memory to a file: one JSON revision per
line, each key's history oldest first, every revision with its content hash.
It needs workspace admin (workspace) or tedi edit (tedi) access. Pick the
login profile with the global -w; --workspace here names the memory source or destination.
import copies a portable bundle into the destination as reviewed revisions. It needs
the sign-in of an organization owner or admin; their agent may run it.`;
}

function oneLine(text: string): string {
	return stripControlChars(text).replace(/\s+/g, " ").trim();
}

function formatHealth(report: MemoryHealthFindings): string {
	const labels: Record<MemoryHealthFinding["kind"], string> = {
		unused: `Facts unused in the last ${report.unusedDays} days`,
		stale_in_use: `Facts still in use and not re-checked in ${report.staleDays} days`,
		duplicate: "Topics with multiple current facts",
		contradiction: "Facts that contradict another current fact",
		orphan: `Unlinked facts among the ${report.orphanWindow} most recently updated`,
	};
	return [
		`Memory health (checked ${oneLine(report.checkedAt)})`,
		...report.findings.flatMap((finding) => [
			`${finding.count}${finding.capped ? "+" : ""}  ${labels[finding.kind]}`,
			...finding.samples.flatMap((sample) => [
				`  - ${oneLine(sample.text)}`,
				`    ${oneLine(sample.detail)}`,
			]),
		]),
		`Memory map ${report.graphLayer.configured ? "connected" : "paused"}`,
		oneLine(report.note),
	].join("\n");
}

export async function readMemory(
	ctx: NativeToolContext & { json: boolean; positionals: string[] },
): Promise<string> {
	const [verb, decisionId] = ctx.positionals;
	if (verb === "similar") {
		if (ctx.positionals.length !== 2 || !decisionId?.trim())
			throw new Error("Usage: tedix memory similar <decision-id> [--json]");
		const raw = await callConfiguredNativeTool(
			ctx,
			"memory.find_similar_decisions",
			{ decisionId },
		);
		const result = parseServerResponse(
			SimilarDecisionsSchema,
			raw,
			"The similar decisions response",
		);
		if (ctx.json) return JSON.stringify(result, null, 2);
		if (result.meta?.degraded) return "The memory graph is unavailable.";
		return (
			result.decisions
				.map(
					(decision) =>
						`${oneLine(decision.decisionId)}  ${oneLine(decision.outcomeStatus)}  ${oneLine(decision.action)}`,
				)
				.join("\n") || "No similar decisions found."
		);
	}

	if (ctx.positionals.length !== 1 || (verb !== "domains" && verb !== "health"))
		throw new Error(memoryUsage());

	if (verb === "domains") {
		const raw = await callConfiguredNativeTool(ctx, "memory.list_domains", {});
		const result = parseServerResponse(
			DomainsSchema,
			raw,
			"The memory domains response",
		);
		if (ctx.json) return JSON.stringify(result, null, 2);
		return (
			result.domains
				.map((domain) =>
					[oneLine(domain.name), oneLine(domain.description ?? "")]
						.filter(Boolean)
						.join("  "),
				)
				.join("\n") || "No memory domains."
		);
	}

	const raw = await callConfiguredNativeTool(
		ctx,
		"memory.get_memory_health_findings",
		{},
	);
	const result = parseServerResponse(
		MemoryHealthFindingsSchema,
		raw,
		"The memory health response",
	);
	return ctx.json ? JSON.stringify(result, null, 2) : formatHealth(result);
}

export async function readMemoryRevisions(
	client: GatewayProjectionClient,
	args: string[],
	options: { limit?: number; json: boolean },
): Promise<string> {
	if (args.length !== 1 || args[0] !== "revisions")
		throw new Error(memoryUsage());
	const input = RecentMemoryRevisionsInputSchema.safeParse({
		limit: options.limit,
	});
	if (!input.success)
		throw new Error("--limit must be an integer from 1 to 100");
	const program = `async () => await home.list_memory_revisions(${JSON.stringify(input.data)})`;
	const response = await resolveCodeResult(
		(page) => client.runCode(page),
		await client.runCode(program),
	);
	if (response.failures)
		throw new Error(innerFailureMessage(response.failures));
	if (response.truncated) throw new Error(truncationErrorMessage(response));
	const result = parseServerResponse(
		RecentMemoryRevisionsOutputSchema,
		response.value,
		"The memory revisions response",
	);
	if (options.json) return JSON.stringify(result, null, 2);
	if (!result.revisions.length)
		return "No organization memory revisions found.";
	return result.revisions
		.map(
			(revision) =>
				`${oneLine(revision.writtenAt)}  ${oneLine(revision.actorKind)} ${oneLine(revision.actorId)}  ${oneLine(revision.source)}  ${oneLine(revision.factId)} #${revision.revision}  ${JSON.stringify(revision.factPreview)}`,
		)
		.join("\n");
}

export async function importMemoryBundle(
	client: GatewayProjectionClient,
	args: string[],
	options: { json: boolean; tedi?: string; workspace?: string; out?: string },
): Promise<string> {
	const [verb, file] = args;
	if (
		verb !== "import" ||
		!file ||
		args.length !== 2 ||
		options.out !== undefined ||
		Boolean(options.tedi) === Boolean(options.workspace)
	)
		throw new Error(memoryUsage());
	const target = MemoryImportInputSchema.shape.target.safeParse(
		options.workspace
			? { kind: "workspace", workspaceId: options.workspace }
			: { kind: "tedi", slug: options.tedi },
	);
	if (!target.success) throw new Error("Use a workspace UUID or a tedi slug");
	const raw = await callGatewayTool(client, "home.import_memory_bundle", {
		target: target.data,
		bundle: await readFile(file, "utf8"),
	});
	const result = parseServerResponse(
		MemoryImportOutputSchema,
		raw,
		"The memory import response",
	);
	return options.json
		? JSON.stringify(result, null, 2)
		: `Imported ${result.imported} memory revisions.`;
}

export async function exportMemoryBundle(
	client: GatewayProjectionClient,
	args: string[],
	options: { workspace?: string; tedi?: string; out?: string; json: boolean },
): Promise<string> {
	if (args.length !== 1 || args[0] !== "export") throw new Error(memoryUsage());
	if (!options.out || Boolean(options.workspace) === Boolean(options.tedi))
		throw new Error(
			"Use exactly one of --workspace <id> or --tedi <id-or-slug>, and -o <file>.",
		);
	const program = options.workspace
		? `async () => await os.export_os_workspace_memory(${JSON.stringify({ workspaceId: options.workspace })})`
		: `async () => await tedis.export_bundle(${JSON.stringify({ tedi: options.tedi })})`;
	const response = await resolveCodeResult(
		(page) => client.runCode(page),
		await client.runCode(program),
	);
	if (response.failures)
		throw new Error(innerFailureMessage(response.failures));
	if (response.truncated) throw new Error(truncationErrorMessage(response));
	const result = parseServerResponse(
		MemoryExportBundleSchema,
		response.value,
		"The memory export response",
	);
	const rows = result.bundle.split("\n").flatMap((line, index) => {
		if (!line.trim()) return [];
		try {
			return [JSON.parse(line) as Record<string, unknown>];
		} catch {
			throw new Error(
				`The memory export contained an unreadable revision line (line ${index + 1})`,
			);
		}
	});
	if (
		rows.length !== result.revisions ||
		rows.some(
			(row) =>
				typeof row.key !== "string" ||
				typeof row.revisionId !== "string" ||
				typeof row.hash !== "string",
		)
	)
		throw new Error("The memory export did not match its revision count");
	// Memory can hold private notes: keep the file readable by its owner only.
	// `mode` applies only on creation, so also chmod a file that already exists.
	const file = await open(options.out, "w", 0o600);
	try {
		await file.chmod(0o600);
		await file.writeFile(result.bundle);
	} finally {
		await file.close();
	}
	const summary = {
		file: options.out,
		keys: result.keys,
		revisions: result.revisions,
	};
	return options.json
		? JSON.stringify(summary, null, 2)
		: `Wrote ${result.revisions} revisions of ${result.keys} memory keys to ${options.out}`;
}
