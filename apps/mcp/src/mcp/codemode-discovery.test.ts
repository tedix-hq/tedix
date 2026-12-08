import { projectCatalogMeta } from "@tedix/mcp-shared/catalog-projection";
import { describe, expect, it } from "vite-plus/test";
import type {
	CatalogToolEntry,
	CatalogPageEntry,
} from "./codemode-catalog-entries";
import {
	CATALOG_SCHEMA_SEARCH_MAX_ROWS,
	catalogSearchesSchemas,
	editDistance,
	enrichToolNotFoundError,
	enrichUnmountedNamespaceError,
	nearestCatalogNamespaces,
	normalizeDiscoverySearchInput,
	normalizeSearchTerms,
	paginateCatalog,
	paginateCatalogEntries,
	compactCatalogDiscoveryResult,
	scoreCatalogSearch,
	searchQueryTerms,
	suggestedCatalogQueries,
} from "./codemode-discovery";

function entry(
	namespace: string,
	tool: string,
	overrides: Partial<CatalogToolEntry> = {},
): CatalogToolEntry {
	return {
		callable: `${namespace}.${tool}`,
		namespace,
		tool,
		name: tool,
		displayName: tool,
		description: `Description for ${tool}`,
		...overrides,
	};
}

function pageEntry(namespace: string, tool: string): CatalogPageEntry {
	return { namespace, tool, meta: entry(namespace, tool) };
}

describe("Code Mode discovery helpers", () => {
	it("compacts rows to one line without skill adverts, keeping paid notices and access", () => {
		const paid =
			"Paid tool: 1 USDC on base. If this call returns payment requirements, return that object directly from code.";
		const full = {
			callable: "gmail.send",
			namespace: "gmail",
			tool: "send",
			name: "Send",
			displayName: "Send",
			description: `${"Send an email message to one or more recipients. ".repeat(4)} 📋 Skills (proven procedures for this tool): • Reply: answer threads ${paid}`,
			annotations: { destructiveHint: true },
			_meta: { "com.tedix/policy": { riskTier: "write" } },
			organization: "11111111-2222-3333-4444-555555555555",
			authorized: false,
			requiredScopes: ["mail.send"],
			missingScopes: ["mail.send"],
		};
		const result = compactCatalogDiscoveryResult(
			{
				results: [full],
				namespaces: { gmail: { send: full } },
				meta: {
					pagination: { limit: 1, offset: 0, total: 1 },
					freshness: { toolCount: 1 },
					discovery: { mode: "ranked", nearestNamespaces: [] },
				},
			},
			(id) => (id === full.organization ? "acme" : undefined),
		);
		expect(result.results).toEqual([
			{
				callable: "gmail.send",
				description: `Send an email message to one or more recipients. ${paid}`,
				descriptionTruncated: true,
				authorized: false,
				missingScopes: ["mail.send"],
				organization: "acme",
				destructive: true,
			},
		]);
		expect(result.namespaces.gmail).toEqual({ send: result.results[0] });
		expect(result.meta).toEqual({
			pagination: { limit: 1, offset: 0, total: 1 },
		});
	});

	it("normalizes search input and search terms", () => {
		expect(normalizeDiscoverySearchInput("  find skills  ")).toEqual({
			includeParameters: false,
			includeOutputSchema: false,
			includeMetadata: false,
			detail: "compact",
			limit: 10,
			offset: 0,
			query: "find skills",
			namespace: "",
			organization: "",
		});
		expect(
			normalizeDiscoverySearchInput({
				query: "  list tools ",
				includeParameters: true,
				limit: 2.8,
				offset: -3,
				namespace: "  tools ",
			}),
		).toEqual({
			includeParameters: true,
			includeOutputSchema: false,
			includeMetadata: false,
			detail: "compact",
			limit: 2,
			offset: 0,
			query: "list tools",
			namespace: "tools",
			organization: "",
		});
		expect(
			normalizeDiscoverySearchInput({ includeMetadata: true }),
		).toMatchObject({ includeMetadata: true, detail: "full" });
		expect(normalizeSearchTerms("List, tools list")).toEqual(["list", "tools"]);
	});

	it.each([{ q: "tools" }, { name: "tools", org: "alpha" }])(
		"rejects unknown keys: %j",
		(input) => {
			expect(() => normalizeDiscoverySearchInput(input)).toThrow(
				/discover.search: unknown argument/,
			);
			for (const key of Object.keys(input)) {
				expect(() => normalizeDiscoverySearchInput(input)).toThrow(`"${key}"`);
			}
			expect(() => normalizeDiscoverySearchInput(input)).toThrow(
				"use { query, namespace, organization, limit, offset, includeParameters, includeOutputSchema, includeMetadata, detail }",
			);
		},
	);

	it.each([
		{ query: 1 },
		{ namespace: [] },
		{ organization: false },
		{ limit: "5" },
		{ offset: null },
		{ includeParameters: 1 },
		{ includeOutputSchema: "true" },
		{ includeMetadata: null },
		{ limit: NaN },
		{ offset: Infinity },
		42,
		null,
		[],
	])("rejects mistyped arguments: %j", (input) => {
		expect(() => normalizeDiscoverySearchInput(input)).toThrow(
			/discover.search:.*; use \{ query, namespace, organization,/,
		);
	});

	it("paginates stable entries without skipping or repeating rows", () => {
		const entries = [
			pageEntry("alpha", "one"),
			pageEntry("alpha", "two"),
			pageEntry("beta", "one"),
			pageEntry("beta", "two"),
		];
		const pages = [0, 2].map((offset) =>
			paginateCatalogEntries(entries, 2, offset, false, false),
		);
		expect(
			pages.flatMap((page) =>
				page.results.map((row) => (row as CatalogToolEntry).callable),
			),
		).toEqual(["alpha.one", "alpha.two", "beta.one", "beta.two"]);
		expect(pages[0]?.meta.pagination).toEqual({
			limit: 2,
			offset: 0,
			total: 4,
		});
		expect(pages[1]?.meta.pagination).toEqual({
			limit: 2,
			offset: 2,
			total: 4,
		});
	});

	it("sorts catalog pagination consistently before applying offsets", () => {
		const catalog = {
			zeta: { later: entry("zeta", "later") },
			alpha: { first: entry("alpha", "first") },
			beta: { middle: entry("beta", "middle") },
		};
		const result = paginateCatalog(catalog, 2, 1, false, false);
		expect(
			result.results.map((row) => (row as CatalogToolEntry).callable),
		).toEqual(["beta.middle", "zeta.later"]);
	});

	it("projects schemas and compacts long descriptions", () => {
		const meta = entry("tools", "search", {
			description: `${"word ".repeat(100)}\n\nPaid tool: use credits`,
			parameters: { type: "object" },
			outputSchema: { type: "string" },
		});
		const compact = projectCatalogMeta(meta, false, false) as Record<
			string,
			unknown
		>;
		expect(compact.parameters).toBeUndefined();
		expect(compact.outputSchema).toBeUndefined();
		expect(compact.descriptionTruncated).toBe(true);
		expect(compact.description).toContain("Paid tool: use credits");
		expect(projectCatalogMeta(meta, true, true, true)).toMatchObject(meta);
	});

	it("calculates edit distance and ranks exact and multi-term names", () => {
		expect(editDistance("kitten", "sitting")).toBe(3);
		expect(editDistance("same", "same")).toBe(0);
		expect(editDistance("", "abc")).toBe(3);
		expect(editDistance("kitten", "sitting", 2)).toBe(3);
		expect(editDistance("kitten", "sitting", 3)).toBe(3);
		const long = "a".repeat(300);
		expect(editDistance(long, `${long}bc`)).toBe(2);

		const exact = entry("tools", "list_skills");
		const partial = entry("tools", "list_skill_metadata");
		expect(
			scoreCatalogSearch(["list", "skills"], "tools", "list_skills", exact)!
				.score,
		).toBeGreaterThan(
			scoreCatalogSearch(
				["list", "skills"],
				"tools",
				"list_skill_metadata",
				partial,
			)!.score,
		);
		const moreTerms = scoreCatalogSearch(
			["list", "skills", "metadata"],
			"tools",
			"list_skills_metadata",
			entry("tools", "list_skills_metadata"),
		)!;
		const fewerTerms = scoreCatalogSearch(
			["list", "skills", "metadata"],
			"tools",
			"list_skills",
			exact,
		)!;
		expect(moreTerms.matchedTerms).toHaveLength(3);
		expect(moreTerms.score).toBeGreaterThan(fewerTerms.score);
	});

	it("ranks the usage tool first for a plain cost question", () => {
		// A tedi asked for a 7-day cost review once got `byline` and `v7` tools
		// for "by" and "7" and never saw the usage tool.
		const tools = [
			entry("cms", "get_byline_field_usage"),
			entry("energy", "tsm_v7_data_day_aggregates_create"),
			entry("apps", "list_tedi_app_assignments_by_app"),
			entry("billing", "get_agent_usage", {
				description: "Cost and usage of each tedi per day for 7 or 30 days.",
			}),
		];
		for (const query of ["usage by tedi", "7 day costs"]) {
			const terms = searchQueryTerms(query);
			const ranked = tools
				.map((tool) => ({
					tool: tool.tool,
					score:
						scoreCatalogSearch(terms, tool.namespace, tool.tool, tool)?.score ??
						0,
				}))
				.sort((a, b) => b.score - a.score);
			expect(ranked[0]!.tool).toBe("get_agent_usage");
		}
		expect(searchQueryTerms("by and for")).toEqual(["by", "and", "for"]);
	});

	it("keeps name bonuses exact when names are tokenized only on a substring hit", () => {
		const score = (terms: string[], ns: string, tool: string) =>
			scoreCatalogSearch(terms, ns, tool, entry(ns, tool))?.score;
		// Name fields 2x12, coverage 20, devoted name 16, name is the query 20.
		expect(score(["list", "skills"], "tools", "list_skills")).toBe(80);
		// Every term in the name, plus a third token: devoted name 2/3 of 16.
		expect(score(["list", "skills"], "tools", "list_skills_metadata")).toBe(
			24 + 20 + 32 / 3,
		);
		// Substrings without equal tokens earn neither bonus.
		expect(score(["list", "skill"], "tools", "lists_skills")).toBe(44);
		// The callable names the query through its namespace token.
		expect(score(["tedis", "list"], "tedis", "list")).toBe(14 + 12 + 20 + 20);
	});

	it("scores a catalog-scale search without serializing or fully walking schemas", () => {
		// A 16k-tool Connect catalog once kept a normalized copy of every
		// description and stringified schema per request; a cold isolate then
		// exceeded the Worker memory limit (Cloudflare 1102). Scoring now reads
		// fields in place: schemas are never serialized, a schema is walked only
		// for a term no stronger field matched, and only up to a bounded prefix.
		const tools: Record<string, CatalogToolEntry> = {};
		const serializations = new Uint32Array(16_000);
		let propertyReads = 0;
		let keyEnumerations = 0;
		const properties = new Proxy(
			Object.fromEntries(
				Array.from({ length: 2_000 }, (_, p) => [
					`field_${p}`,
					{ type: "string", description: "Executor field." },
				]),
			),
			{
				ownKeys(target) {
					keyEnumerations++;
					return Reflect.ownKeys(target);
				},
				get(target, key, receiver) {
					propertyReads++;
					return Reflect.get(target, key, receiver);
				},
			},
		);
		for (let i = 0; i < serializations.length; i++) {
			const name = `assign_work_executor_${i}`;
			tools[name] = entry("work", name, {
				description: "Assign work executor. ".repeat(300),
				parameters: {
					type: "object",
					properties,
					toJSON() {
						serializations[i] = serializations[i]! + 1;
						return {};
					},
				},
			});
		}
		for (const query of [
			"assign work executor",
			"work executor quarterlyledger",
		]) {
			const terms = normalizeSearchTerms(query);
			for (const [name, meta] of Object.entries(tools)) {
				expect(scoreCatalogSearch(terms, "work", name, meta)).not.toBeNull();
			}
			expect(nearestCatalogNamespaces(query, { work: tools })[0]).toMatchObject(
				{
					namespace: "work",
					tools: serializations.length,
				},
			);
		}
		expect(serializations.every((count) => count === 0)).toBe(true);
		// Only the unmatched "quarterlyledger" term reaches the schema. Shared
		// schema prefixes reuse their query-bounded match, and the first walk stops
		// at the indexed prefix long before 2,000 properties.
		const readsPerEntry = propertyReads / serializations.length;
		expect(readsPerEntry).toBeGreaterThan(0);
		expect(readsPerEntry).toBeLessThan(1);
		expect(keyEnumerations).toBe(1);
	});

	it("matches schema text inside the indexed prefix only", () => {
		const terms = normalizeSearchTerms("invoiceNumber");
		const schema = (prefix: number) => ({
			type: "object",
			properties: {
				...Object.fromEntries(
					Array.from({ length: prefix }, (_, p) => [
						`f${p}`,
						{ type: "string" },
					]),
				),
				invoiceNumber: { type: "string" },
			},
		});
		const near = entry("billing", "get_record", { parameters: schema(2) });
		const far = entry("billing", "get_record", { parameters: schema(400) });
		expect(
			scoreCatalogSearch(terms, "billing", "get_record", near),
		).toMatchObject({ matchedTerms: ["invoicenumber"] });
		expect(scoreCatalogSearch(terms, "billing", "get_record", far)).toBeNull();

		let keyEnumerations = 0;
		const sharedProperties = new Proxy(
			{
				invoiceNumber: { type: "string" },
				...Object.fromEntries(
					Array.from({ length: 64 }, (_, p) => [
						`shared_${p}`,
						{ type: "string" },
					]),
				),
			},
			{
				ownKeys(target) {
					keyEnumerations++;
					return Reflect.ownKeys(target);
				},
			},
		);
		for (const name of ["get_first", "get_second"]) {
			expect(
				scoreCatalogSearch(
					terms,
					"billing",
					name,
					entry("billing", name, {
						parameters: { type: "object", properties: sharedProperties },
					}),
				),
			).toMatchObject({ matchedTerms: ["invoicenumber"] });
		}
		expect(keyEnumerations).toBe(1);
	});

	it("skips schema walks on an unfiltered catalog-scale search", () => {
		const schemaReads = { count: 0 };
		const parameters = new Proxy(
			{ type: "object", properties: { invoiceNumber: { type: "string" } } },
			{
				ownKeys(target) {
					schemaReads.count++;
					return Reflect.ownKeys(target);
				},
			},
		);
		const tools = Object.fromEntries(
			Array.from({ length: CATALOG_SCHEMA_SEARCH_MAX_ROWS + 1 }, (_, i) => [
				`get_record_${i}`,
				entry("billing", `get_record_${i}`, { parameters }),
			]),
		);
		const catalog = { billing: tools };
		expect(catalogSearchesSchemas(catalog)).toBe(false);
		expect(catalogSearchesSchemas(catalog, true)).toBe(true);
		expect(
			catalogSearchesSchemas({ billing: { one: tools.get_record_0! } }),
		).toBe(true);
		const terms = normalizeSearchTerms("invoiceNumber");
		const meta = tools.get_record_0!;
		expect(
			scoreCatalogSearch(terms, "billing", "get_record_0", meta, false),
		).toBeNull();
		expect(schemaReads.count).toBe(0);
		// The hint pass follows the catalog's size rule, so it walks no schema.
		nearestCatalogNamespaces("invoiceNumber", catalog);
		expect(schemaReads.count).toBe(0);
		// A namespace-filtered search still matches parameter names.
		expect(
			scoreCatalogSearch(terms, "billing", "get_record_0", meta, true),
		).toMatchObject({ matchedTerms: ["invoicenumber"] });
	});

	it("finds nearest namespaces and useful query suggestions", () => {
		const catalog = {
			skills: {
				list_skills: entry("skills", "list_skills"),
			},
			billing: {
				get_invoice: entry("billing", "get_invoice"),
			},
		};
		expect(nearestCatalogNamespaces("skils", catalog)[0]?.namespace).toBe(
			"skills",
		);
		// A typo of a tool-name token scores its namespace, and repeat searches
		// over the same catalog give the same hint.
		for (let run = 0; run < 2; run++) {
			expect(nearestCatalogNamespaces("invoise", catalog)).toEqual([
				{
					namespace: "billing",
					score: 2,
					tools: 1,
					sampleTools: ["get_invoice"],
				},
			]);
		}
		expect(
			suggestedCatalogQueries(["skills", "missing", "extra"], catalog),
		).toEqual(["skills", "skills missing extra"]);
	});

	it("enriches missing tool and namespace errors", () => {
		const toolError = enrichToolNotFoundError('Tool "list_skils" not found', [
			"skills.list_skills",
			"billing.get_invoice",
		]);
		expect(toolError).toContain("Closest callables: skills.list_skills");
		expect(toolError).toContain('discover.search({ query: "list skils" })');

		const namespaceError = enrichUnmountedNamespaceError(
			"skills is not defined",
			new Set(["skills"]),
			new Set(),
			new Set(["skills"]),
		);
		expect(namespaceError).toContain('Namespace "skills" is unavailable');
		expect(namespaceError).toContain("Use discover.search");
		expect(
			enrichUnmountedNamespaceError(
				"unknown is not defined",
				new Set(["skills"]),
				new Set(),
				null,
			),
		).toBe("unknown is not defined");
	});

	it.each(["email_send", "tedi.email_send"])(
		"suggests the renamed tedi callable for %s without repeating the failed name",
		(missed) => {
			const error = enrichToolNotFoundError(`Tool "${missed}" not found`, [
				"tedi.email_send",
				"tedix.email_send",
				"tedi.send_tedi_email",
			]);
			expect(error).toContain("Closest callables: tedi.send_tedi_email.");
		},
	);

	it("loads callable suggestions only for matching missing-tool errors", () => {
		let reads = 0;
		const callables = () => {
			reads++;
			return ["skills.list_skills"];
		};
		expect(enrichToolNotFoundError("Execution timed out", callables)).toBe(
			"Execution timed out",
		);
		expect(reads).toBe(0);
		expect(
			enrichToolNotFoundError('Tool "list_skils" not found', callables),
		).toContain("skills.list_skills");
		expect(reads).toBe(1);
	});
});
