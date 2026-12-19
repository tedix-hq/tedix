import { describe, expect, it } from "vite-plus/test";
import { coreTable } from "../core-store/client";
import { organizations } from "../schema/organizations";
import { tedis } from "../schema/tedis";
import { createMigratedStore } from "../test/migrated-stores";
import {
	listMuscleMemory,
	upsertMuscleMemory,
} from "./cognitive/muscle-memory";
import {
	isSkillReadableByTedi,
	type SkillReadabilitySubject,
} from "./cognitive/skill-lookups";
import { computeSkillPromotionBlockers } from "./cognitive/skill-promotion";
import { parseSkillFrontmatterCapabilities } from "./cognitive/skill-tool-metadata";
import { validateSkillInput } from "./cognitive/skill-validation";
import { validateWorkflowSource } from "./cognitive/workflow-source-validation";

it.each(["d1", "postgres"] as const)(
	"%s registers concurrent writes under one procedure and protects its organization",
	async (store) => {
		const { db, close } = await createMigratedStore(store);
		try {
			await db.insert(coreTable(db, organizations)).values([
				{ id: "org-1", name: "One", slug: "one" },
				{ id: "org-2", name: "Two", slug: "two" },
			]);
			await db.insert(coreTable(db, tedis)).values({
				id: "tedi-1",
				organizationId: "org-1",
				name: "Review",
				slug: "review",
			});
			const procedure = {
				tediId: "tedi-1",
				organizationId: "org-1",
				kind: "action_template",
				origin: "manual",
				name: "Review",
			} as const;
			const entries = await Promise.all(
				["one", "two"].map((id) =>
					upsertMuscleMemory(db, {
						...procedure,
						id,
						allowedNamespaces: ["review"],
					}),
				),
			);
			expect(entries[0]?.id).toEqual(entries[1]?.id);
			await expect(
				upsertMuscleMemory(db, {
					...procedure,
					id: "foreign",
					organizationId: "org-2",
				}),
			).rejects.toThrow("belongs to another organization");
			expect(
				await listMuscleMemory(db, "org-1", "tedi-1", {
					includeUnproven: true,
				}),
			).toEqual([
				expect.objectContaining({
					id: entries[0]?.id,
					version: 2,
					allowedNamespaces: ["review"],
				}),
			]);
		} finally {
			await close();
		}
	},
);

const makeEntry = (
	overrides: Partial<SkillReadabilitySubject>,
): SkillReadabilitySubject =>
	({
		tediId: null,
		visibility: "org",
		...overrides,
	}) as SkillReadabilitySubject;

const makePromotionDb = (
	...rowSets: Array<Array<Record<string, unknown>>>
): Parameters<typeof computeSkillPromotionBlockers>[0] => {
	let index = 0;
	const nextRows = () => rowSets[index++] ?? [];
	return {
		select: () => ({
			from: () => ({
				where: () => {
					const rows = nextRows();
					return rows;
				},
			}),
		}),
	} as unknown as Parameters<typeof computeSkillPromotionBlockers>[0];
};

const makePromotionEntry = (
	overrides: Partial<Parameters<typeof computeSkillPromotionBlockers>[1]> = {},
): Parameters<typeof computeSkillPromotionBlockers>[1] =>
	({
		id: "skill-1",
		organizationId: "org-1",
		title: "CMS Transfer",
		slug: "cms-transfer",
		content: "# CMS Transfer",
		appId: "app-1",
		...overrides,
	}) as Parameters<typeof computeSkillPromotionBlockers>[1];

describe("validateSkillInput", () => {
	it("rejects a malformed grounding policy at write time", async () => {
		// Silently defaulting a typo'd policy to "no grounding required" is the
		// exact failure this gate exists to prevent — the skill would believe it
		// declared a standard of proof the runtime never enforces.
		const result = await validateSkillInput({} as never, {
			title: "Ungrounded Market Report",
			description: "Publish a market report with a typo'd grounding policy",
			summary: "grounding policy validation test",
			content: `---
capabilities:
  grounding:
    required: yes-please
    minCasualScore: 1.0
---
Publish the report.`,
			toolSlugs: ["list_skills"],
		});

		expect(result.valid).toBe(false);
		const grounding = result.errors.filter(
			(issue) => issue.code === "SKILL_GROUNDING_INVALID",
		);
		expect(grounding).toHaveLength(2);
		expect(grounding.map((issue) => issue.path).sort()).toEqual([
			"capabilities.grounding.minCasualScore",
			"capabilities.grounding.required",
		]);
	});

	it.each([
		["scripts/workflow.js"],
		["scripts/workflow.mjs"],
		["scripts/workflow.cjs"],
	])(
		"rejects %s because skill workflows execute workflow.ts snapshots",
		async (path) => {
			const result = await validateSkillInput({} as never, {
				title: "Legacy JS Workflow",
				description: "A skill with an unsupported JavaScript workflow file",
				summary: "legacy JS workflow validation test",
				content: "Run a deterministic workflow.",
				files: {
					[path]:
						"export default { async run(event, step, env) { return {}; } }",
				},
			});

			expect(result.valid).toBe(false);
			expect(result.errors).toContainEqual({
				code: "UNSUPPORTED_WORKFLOW_JS",
				message: `Executable skill workflows must use files['scripts/workflow.ts']; ${path} is not supported by run_skill_workflow`,
				path: `files["${path}"]`,
			});
		},
	);

	it("warns on secret-looking literals in content and files without echoing them", async () => {
		const result = await validateSkillInput({} as never, {
			title: "Leaky Skill",
			description: "A skill that embeds credentials it should reference",
			summary: "secret literal lint test",
			content:
				"Call the API with header `X-API-Key: sk_live1234567890abcdef` and go.",
			files: {
				// Joined at runtime so the repository secret scan sees no key header.
				"references/key.pem": [
					"-----BEGIN RSA",
					"PRIVATE KEY-----\nMIIEow...\n-----END RSA PRIVATE KEY-----",
				].join(" "),
			},
		});

		// Heuristic lint — warnings, never write rejections.
		expect(result.valid).toBe(true);
		const secretWarnings = result.warnings.filter(
			(warning) => warning.code === "SKILL_SECRET_LITERAL",
		);
		expect(secretWarnings.map((warning) => warning.path)).toEqual([
			"content",
			'files["references/key.pem"]',
		]);
		for (const warning of secretWarnings) {
			expect(warning.message).not.toContain("sk_live1234567890abcdef");
			expect(warning.message).not.toContain("MIIEow");
		}
	});

	it("does not flag placeholder-style credential prose as a secret literal", async () => {
		const result = await validateSkillInput({} as never, {
			title: "Clean Auth Skill",
			description: "Documents auth wiring using placeholders only",
			summary: "secret literal negative test",
			content:
				"Set `X-API-Key: sk_...` from the connection, or `Authorization: Bearer <token>`.",
		});

		expect(
			result.warnings.filter((w) => w.code === "SKILL_SECRET_LITERAL"),
		).toEqual([]);
	});

	it("rejects malformed expected workflow outcomes", async () => {
		const result = await validateSkillInput({} as never, {
			title: "Malformed Reliability Skill",
			description: "Declares an invalid expected terminal outcome",
			summary: "reliability policy validation",
			content: `---
capabilities:
  reliability:
    parameter: mode
    expectedTerminalStatuses:
      timeout: timed-out
---

# Invalid outcome policy`,
		});

		expect(result.valid).toBe(false);
		expect(result.errors).toContainEqual(
			expect.objectContaining({
				code: "SKILL_RELIABILITY_INVALID",
				path: "capabilities.reliability.expectedTerminalStatuses.timeout",
			}),
		);
	});
});

describe("parseSkillFrontmatterCapabilities", () => {
	it("parses canonical workflow capabilities from YAML frontmatter", () => {
		const content = `---
name: research-skill
capabilities:
  network: true
  mcp:
    notion: [search, getPage]
    firecrawl:
      - scrape
      - crawl
      - scrape
---

# Research`;

		expect(parseSkillFrontmatterCapabilities(content)).toEqual({
			network: true,
			mcp: {
				notion: ["search", "getPage"],
				firecrawl: ["scrape", "crawl"],
			},
		});
	});

	it("ignores non-boolean network and malformed frontmatter capabilities", () => {
		expect(
			parseSkillFrontmatterCapabilities(`---
capabilities:
  network: "true"
  mcp:
    notion: search
---

# Research`),
		).toEqual({
			network: false,
			mcp: {},
		});

		expect(
			parseSkillFrontmatterCapabilities(`---
capabilities: [broken
---
# Broken`),
		).toEqual({ network: false, mcp: {} });
	});
});

describe("validateWorkflowSource sandbox boundary", () => {
	const runnable = (body: string, imports = "") => `${imports}
export default {
  async run(event, step, env) {
    ${body}
  }
};`;

	it("allows the Cloudflare workflow primitive import", () => {
		expect(
			validateWorkflowSource(
				runnable(
					'await step.do("proof", async () => ({ ok: true }));',
					'import { NonRetryableError } from "cloudflare:workflows";',
				),
				"scripts/workflow.ts",
				{ network: false, mcp: {} },
			),
		).toEqual([]);
	});

	it.each([
		'import { env } from "cloudflare:workers";',
		'import { connect } from "cloudflare:sockets";',
		'import fs from "node:fs";',
		'import "untrusted-package";',
	])("rejects tenant runtime import %s", (runtimeImport) => {
		const issues = validateWorkflowSource(
			runnable("return { ok: true };", runtimeImport),
			"scripts/workflow.ts",
			{ network: false, mcp: {} },
		);
		expect(issues.map((issue) => issue.code)).toContain(
			"WORKFLOW_RUNTIME_IMPORT_NOT_ALLOWED",
		);
	});

	it("allows erased type-only imports", () => {
		expect(
			validateWorkflowSource(
				runnable(
					"return { ok: true };",
					'import type { WorkflowEvent } from "cloudflare:workers";',
				),
				"scripts/workflow.ts",
				{ network: false, mcp: {} },
			),
		).toEqual([]);
	});

	it("requires network authority and durable fetch placement independently", () => {
		const durableFetch = runnable(
			'await step.do("fetch", async () => fetch("https://example.com"));',
		);
		expect(
			validateWorkflowSource(durableFetch, "scripts/workflow.ts", {
				network: false,
				mcp: {},
			}).map((issue) => issue.code),
		).toContain("WORKFLOW_NETWORK_WITHOUT_CAPABILITY");
		expect(
			validateWorkflowSource(durableFetch, "scripts/workflow.ts", {
				network: true,
				mcp: {},
			}),
		).toEqual([]);

		const replayUnsafeFetch = runnable(
			'const response = await fetch("https://example.com"); return response.status;',
		);
		expect(
			validateWorkflowSource(replayUnsafeFetch, "scripts/workflow.ts", {
				network: true,
				mcp: {},
			}).map((issue) => issue.code),
		).toContain("WORKFLOW_NETWORK_OUTSIDE_STEP");
	});
});

describe("validateWorkflowSource scanner regressions", () => {
	const manifest = { network: false, mcp: {} };

	it("accepts a template literal nested inside another template's interpolation", () => {
		const source = `
function rows(items) {
  return \`<ul>\${items.map((i) => \`<li>\${i}</li>\`).join("")}</ul>\`;
}
export default {
  async run(event, step, env) {
    return await step.do("render", async () => rows(["a"]));
  }
};`;
		expect(
			validateWorkflowSource(source, "scripts/workflow.ts", manifest).map(
				(issue) => issue.code,
			),
		).not.toContain("WORKFLOW_NO_DEFAULT_EXPORT");
	});

	it("accepts regex literals containing quotes and trailing escaped slashes", () => {
		const source = `
function esc(s) {
  return String(s).replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function bare(u) {
  return String(u).replace(/^https?:\\/\\//, "");
}
export default {
  async run(event, step, env) {
    return await step.do("clean", async () => esc(bare("https://x.dev")));
  }
};`;
		expect(
			validateWorkflowSource(source, "scripts/workflow.ts", manifest).map(
				(issue) => issue.code,
			),
		).not.toContain("WORKFLOW_NO_DEFAULT_EXPORT");
	});

	it("does not mistake division for a regex literal", () => {
		const source = `
const HALF = 10 / 2;
function ratio(a, b) {
  return a / b / HALF;
}
export default {
  async run(event, step, env) {
    return await step.do("math", async () => ratio(4, 2));
  }
};`;
		expect(
			validateWorkflowSource(source, "scripts/workflow.ts", manifest),
		).toEqual([]);
	});

	it("still sees replay-unsafe fetch inside a template interpolation", () => {
		const source = `
export default {
  async run(event, step, env) {
    const label = \`status: \${await fetch("https://example.com").then((r) => r.status)}\`;
    return label;
  }
};`;
		expect(
			validateWorkflowSource(source, "scripts/workflow.ts", {
				network: true,
				mcp: {},
			}).map((issue) => issue.code),
		).toContain("WORKFLOW_NETWORK_OUTSIDE_STEP");
	});
});

describe("computeSkillPromotionBlockers", () => {
	it("blocks promotion when SKILL.md MCP tool metadata cannot be resolved", async () => {
		const entry = makePromotionEntry({
			content: `---
metadata:
  "io.modelcontextprotocol/tools": ["notion_fetch", "cms_posts_create"]
---

# CMS Transfer`,
		});

		const blockers = await computeSkillPromotionBlockers(
			makePromotionDb([{ id: "tool-1", toolId: "cms_posts_create" }], []),
			entry,
		);

		expect(blockers).toEqual([
			{
				code: "UNRESOLVED_MCP_TOOL_METADATA",
				field: "metadata.io.modelcontextprotocol/tools",
				before: ["notion_fetch", "cms_posts_create"],
				after: ["notion_fetch"],
				note: "unresolved metadata tools: notion_fetch",
			},
		]);
	});

	it("blocks promotion when metadata names exist without an app scope", async () => {
		const blockers = await computeSkillPromotionBlockers(
			makePromotionDb([]),
			makePromotionEntry({
				appId: null,
				content: `---
metadata:
  "io.modelcontextprotocol/tools": ["cms_posts_create"]
---

# CMS Transfer`,
			}),
		);

		expect(blockers).toEqual([
			{
				code: "UNRESOLVED_MCP_TOOL_METADATA",
				field: "metadata.io.modelcontextprotocol/tools",
				before: ["cms_posts_create"],
				note: "skill has MCP tool metadata but no appId scope, so tool names cannot be resolved before promotion",
			},
		]);
	});

	it("returns a structured blocker when a baseline skill already owns the slug", async () => {
		const blockers = await computeSkillPromotionBlockers(
			makePromotionDb([{ id: "baseline-1" }]),
			makePromotionEntry({ content: "# CMS Transfer" }),
		);

		expect(blockers).toEqual([
			{
				code: "BASELINE_SLUG_EXISTS",
				field: "slug",
				before: "cms-transfer",
				after: "baseline-1",
				note: 'baseline skill baseline-1 already uses slug "cms-transfer"',
			},
		]);
	});
});

describe("isSkillReadableByTedi", () => {
	const tediA = "tedi-a";
	const tediB = "tedi-b";

	it("baseline non-private skills are readable by any tedi and by anonymous callers", () => {
		const baselineOrg = makeEntry({ tediId: null, visibility: "org" });
		const baselineShared = makeEntry({ tediId: null, visibility: "shared" });
		expect(isSkillReadableByTedi(baselineOrg, tediA)).toBe(true);
		expect(isSkillReadableByTedi(baselineShared, tediA)).toBe(true);
		expect(isSkillReadableByTedi(baselineOrg)).toBe(true);
	});

	it("baseline private skills are hidden from everyone", () => {
		const baselinePrivate = makeEntry({ tediId: null, visibility: "private" });
		expect(isSkillReadableByTedi(baselinePrivate, tediA)).toBe(false);
		expect(isSkillReadableByTedi(baselinePrivate)).toBe(false);
	});

	it("a tedi can read its own skills at every visibility", () => {
		for (const visibility of ["private", "shared", "org"] as const) {
			const own = makeEntry({ tediId: tediA, visibility });
			expect(isSkillReadableByTedi(own, tediA)).toBe(true);
		}
	});

	it("another tedi's skills are never readable — even shared/org — until promoted to baseline", () => {
		for (const visibility of ["private", "shared", "org"] as const) {
			const other = makeEntry({ tediId: tediB, visibility });
			expect(isSkillReadableByTedi(other, tediA)).toBe(false);
		}
	});

	it("anonymous callers cannot read any tedi-scoped skills", () => {
		const tediScoped = makeEntry({ tediId: tediA, visibility: "org" });
		expect(isSkillReadableByTedi(tediScoped)).toBe(false);
	});
});

// Lifecycle advancement/demotion tests live in ./skill-lifecycle.test.ts
// (execute-to-promote engine).
