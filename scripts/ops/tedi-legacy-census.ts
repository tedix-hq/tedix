/**
 * Fleet legacy census of tedi-runtime Durable Objects.
 *
 * Pages the Cloudflare AgentTediDO object list (so orphaned objects whose name
 * is their id are included), sends each page of ids with stored data to the
 * platform-admin `inspect_runtime_legacy_census` tool, and prints one JSON
 * receipt: aggregate counts per legacy predicate, their union, inspected and
 * unreadable totals, and inventory coverage. No object ids or payloads.
 *
 * The runtime reads each object's storage without starting it; see
 * apps/tedi-runtime/src/legacy-census.ts. Waking a cold object still runs its
 * class constructor. Run it only under the production-change approval.
 *
 * Usage:
 *   bun scripts/ops/tedi-legacy-census.ts --namespace <AgentTediDO namespace id>
 *     [--organization org_tedix] [--workspace connect] [--page-size 100]
 *     [--list-only]
 *
 * Needs a `cf` login for the account and a Tedix CLI profile whose identity
 * holds platform:admin. Exits 1 when coverage is incomplete.
 */

import { parseArgs } from "node:util";

const PREDICATES = [
	"unimportedLegacyHistory",
	"thinkScheduledTasks",
	"maintenanceLegacyUncancelled",
	"declaredScheduleRows",
	"preCutoverFacetHistory",
	"legacyFacetWakeRows",
] as const;
type Counts = Record<(typeof PREDICATES)[number], number>;

interface InventoryObject {
	id: string;
	hasStoredData: boolean;
}

interface CensusPage {
	requested: number;
	inspected: number;
	unreadable: number;
	invalidIds: number;
	inert: number;
	lifecycleStarted: number;
	partial: number;
	counts: Counts;
	legacyFacetWakeRowCount: number;
	union: number;
	unreadableByPredicate: Counts;
	facets: { inspected: number; unreadable: number };
}

const INVENTORY_LIMIT = 1000;
const CALLABLE = /^[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*$/;
const OBJECT_ID = /^[0-9a-f]{64}$/;

export function parseOptions(args: string[]) {
	const { values } = parseArgs({
		args: args[0] === "--" ? args.slice(1) : args,
		options: {
			namespace: { type: "string" },
			organization: { type: "string", default: "org_tedix" },
			workspace: { type: "string", default: "connect" },
			"page-size": { type: "string", default: "100" },
			"list-only": { type: "boolean", default: false },
		},
	});
	const pageSize = Number(values["page-size"]);
	if (!values.namespace || !/^[0-9a-f]{32}$/.test(values.namespace))
		throw new Error("--namespace must be the 32-hex AgentTediDO namespace id.");
	if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100)
		throw new Error("--page-size must be an integer from 1 to 100.");
	return {
		namespace: values.namespace,
		organization: values.organization!,
		workspace: values.workspace!,
		pageSize,
		listOnly: values["list-only"]!,
	};
}

async function run(
	command: string[],
): Promise<{ stdout: string; stderr: string }> {
	const child = Bun.spawn(command, { stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (code !== 0)
		throw new Error(
			`${command[0]} exited ${code}: ${stderr.trim().slice(0, 500)}`,
		);
	return { stdout, stderr };
}

/** The Cloudflare CLI prints result_info on stderr when stdout is a bare array. */
export function parseInventoryPage(
	raw: string,
	stderr: string,
): { objects: InventoryObject[]; cursor: string | null } {
	const parsed = JSON.parse(raw) as unknown;
	const envelope =
		parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as {
					result?: unknown;
					result_info?: unknown;
				})
			: null;
	const items = Array.isArray(parsed) ? parsed : envelope?.result;
	if (!Array.isArray(items))
		throw new Error("Unexpected Cloudflare object list output.");
	const metadata = stderr.match(/^result_info: (.+)$/m)?.[1];
	const resultInfo = (envelope?.result_info ??
		(metadata ? JSON.parse(metadata) : null)) as {
		count?: unknown;
		cursor?: unknown;
	} | null;
	if (
		!resultInfo ||
		resultInfo.count !== items.length ||
		(resultInfo.cursor != null && typeof resultInfo.cursor !== "string")
	)
		throw new Error(
			"The object list did not confirm page count and pagination.",
		);
	const objects = items.map((item) => {
		const row = item as { id?: unknown; hasStoredData?: unknown } | null;
		if (
			typeof row?.id !== "string" ||
			!OBJECT_ID.test(row.id) ||
			typeof row.hasStoredData !== "boolean"
		)
			throw new Error(
				"Object list returned an invalid object or storage flag.",
			);
		return { id: row.id, hasStoredData: row.hasStoredData };
	});
	return { objects, cursor: resultInfo.cursor || null };
}

async function listInventory(namespace: string) {
	const objects: InventoryObject[] = [];
	const seenCursors = new Set<string>();
	let cursor: string | null = null;
	let pages = 0;
	for (;;) {
		const command = [
			"cf",
			"durable-objects",
			"namespaces",
			"objects",
			"list",
			"--id",
			namespace,
			"--limit",
			String(INVENTORY_LIMIT),
		];
		if (cursor) command.push("--cursor", cursor);
		const { stdout, stderr } = await run(command);
		const page = parseInventoryPage(stdout, stderr);
		pages += 1;
		objects.push(...page.objects);
		if (!page.cursor) break;
		if (seenCursors.has(page.cursor))
			throw new Error("The object list repeated a pagination cursor.");
		seenCursors.add(page.cursor);
		cursor = page.cursor;
	}
	if (new Set(objects.map((o) => o.id)).size !== objects.length)
		throw new Error("The object list repeated an id across pages.");
	return { objects, pages };
}

function unwrap(raw: string): unknown {
	const parsed = JSON.parse(raw) as Record<string, unknown>;
	return parsed && "executionId" in parsed && "result" in parsed
		? parsed.result
		: parsed;
}

async function tedixCode(
	options: { organization: string; workspace: string },
	code: string,
): Promise<unknown> {
	const { stdout } = await run([
		"tedix",
		"--organization",
		options.organization,
		"--workspace",
		options.workspace,
		"code",
		code,
		"--json",
	]);
	return unwrap(stdout);
}

async function findCallable(options: {
	organization: string;
	workspace: string;
}): Promise<string> {
	const found = (await tedixCode(
		options,
		'async () => await discover.search({ query: "inspect runtime legacy census", limit: 10 })',
	)) as
		| { results?: Array<{ callable?: string }> }
		| Array<{ callable?: string }>;
	const results = Array.isArray(found) ? found : (found.results ?? []);
	const callable = results
		.map((r) => r.callable)
		.find((name) => !!name && /\.inspect_runtime_legacy_census$/.test(name));
	if (!callable || !CALLABLE.test(callable))
		throw new Error(
			"inspect_runtime_legacy_census is not in this profile's catalog (needs platform:admin and a deployed API).",
		);
	return callable;
}

function emptyCounts(): Counts {
	return Object.fromEntries(PREDICATES.map((p) => [p, 0])) as Counts;
}

export function addPage(total: CensusPage, page: CensusPage): void {
	for (const key of [
		"requested",
		"inspected",
		"unreadable",
		"invalidIds",
		"inert",
		"lifecycleStarted",
		"partial",
		"legacyFacetWakeRowCount",
		"union",
	] as const)
		total[key] += page[key];
	for (const p of PREDICATES) {
		total.counts[p] += page.counts[p];
		total.unreadableByPredicate[p] += page.unreadableByPredicate[p];
	}
	total.facets.inspected += page.facets.inspected;
	total.facets.unreadable += page.facets.unreadable;
}

async function main() {
	const options = parseOptions(process.argv.slice(2));
	const startedAt = new Date().toISOString();
	const inventory = await listInventory(options.namespace);
	const stored = inventory.objects.filter((o) => o.hasStoredData);
	const coverage = {
		objects: inventory.objects.length,
		withStoredData: stored.length,
		// Objects without stored data hold no legacy state and are never woken.
		withoutStoredData: inventory.objects.length - stored.length,
		inventoryPages: inventory.pages,
		inventoryExhausted: true,
	};
	if (options.listOnly) {
		console.log(JSON.stringify({ startedAt, coverage }, null, 2));
		return;
	}
	const callable = await findCallable(options);
	const total: CensusPage = {
		requested: 0,
		inspected: 0,
		unreadable: 0,
		invalidIds: 0,
		inert: 0,
		lifecycleStarted: 0,
		partial: 0,
		counts: emptyCounts(),
		legacyFacetWakeRowCount: 0,
		union: 0,
		unreadableByPredicate: emptyCounts(),
		facets: { inspected: 0, unreadable: 0 },
	};
	const deployedShas = new Set<string>();
	let failedPages = 0;
	let failedPageObjects = 0;
	for (let i = 0; i < stored.length; i += options.pageSize) {
		const ids = stored.slice(i, i + options.pageSize).map((o) => o.id);
		try {
			const response = (await tedixCode(
				options,
				`async () => await ${callable}({ objectIds: ${JSON.stringify(ids)} })`,
			)) as { ok?: boolean; deployedSha?: string; page?: CensusPage };
			if (
				!response?.ok ||
				!response.page ||
				response.page.requested !== ids.length ||
				!Number.isSafeInteger(response.page.legacyFacetWakeRowCount) ||
				!Number.isSafeInteger(response.page.counts?.legacyFacetWakeRows) ||
				!Number.isSafeInteger(
					response.page.unreadableByPredicate?.legacyFacetWakeRows,
				)
			)
				throw new Error("unexpected census response");
			addPage(total, response.page);
			if (response.deployedSha) deployedShas.add(response.deployedSha);
		} catch (error) {
			failedPages += 1;
			failedPageObjects += ids.length;
			console.error(
				`census page ${i / options.pageSize + 1} failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	const complete =
		failedPageObjects === 0 &&
		total.requested === stored.length &&
		total.inspected === stored.length &&
		total.partial === 0;
	console.log(
		JSON.stringify(
			{
				startedAt,
				finishedAt: new Date().toISOString(),
				deployedShas: [...deployedShas],
				coverage: {
					...coverage,
					censusPagesFailed: failedPages,
					objectsInFailedPages: failedPageObjects,
					complete,
				},
				census: total,
			},
			null,
			2,
		),
	);
	if (!complete) process.exitCode = 1;
}

if (import.meta.main) {
	main().catch((error) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	});
}
