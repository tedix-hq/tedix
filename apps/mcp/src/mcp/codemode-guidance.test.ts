import { describe, expect, it } from "vite-plus/test";

import { modernDiscoverInstructions } from "../codemode-fast-paths";
import {
	buildCodeModeDescription,
	capServerInstructions,
	codeModeInstructionParts,
	MAX_CODEMODE_DESCRIPTION_CHARS,
	MAX_SERVER_INSTRUCTIONS_CHARS,
} from "./codemode-guidance";
import { CONNECT_PAYMENT_DENIED } from "./connect-payment-policy";

function connectDescription(compactTypes = "") {
	return buildCodeModeDescription({
		toolCount: 1_800,
		namespaceCount: 120,
		moduleNames: ["zod", "date-fns"],
		compactTypes,
		connectionAppSlug: "connect",
		timeoutMs: 330_000,
	});
}

describe("code tool description budget", () => {
	it("keeps the discovery loop, approvals and result envelope", () => {
		const { description } = connectDescription();
		expect(description.length).toBeLessThanOrEqual(4_000);
		for (const required of [
			"discover.search",
			"discover.describe",
			"includeOutputSchema",
			"authorized: false",
			"Never guess tool names",
			"confirmDestructive",
			"__tedix_truncated",
			"__tedix_result_handle",
			"discover.read_result",
			"completionEvidence",
			"evidenceRefs",
			"read_execution",
			"retry.blocked",
			"/skill-runs/{runId}/media/{artifactPath}",
			"nearestNamespaces",
			"codemode.__runtime()",
			"330 s of wall time",
			"100 requests per minute",
			"flow.run",
			"no host, fs, require, process or external fetch",
			"exact slug or ID",
			"discover.list_namespaces({ countsOnly: true })",
			"Treat readOnlyHint and destructiveHint as advisory",
			CONNECT_PAYMENT_DENIED,
		])
			expect(description).toContain(required);
	});

	it("drops per-tool types that would pass the budget", () => {
		const huge = `declare namespace big {\n${"  function x(): void;\n".repeat(500)}}`;
		const result = connectDescription(huge);
		expect(result.compactTypesInlined).toBe(false);
		expect(result.description).not.toContain("declare namespace big");
		expect(result.description.length).toBeLessThanOrEqual(
			MAX_CODEMODE_DESCRIPTION_CHARS,
		);
	});

	it("inlines per-tool types that fit", () => {
		const result = buildCodeModeDescription({
			toolCount: 3,
			namespaceCount: 4,
			moduleNames: [],
			compactTypes: "declare namespace crm { function list(): void; }",
			connectionAppSlug: "crm-app",
			timeoutMs: 330_000,
		});
		expect(result.compactTypesInlined).toBe(true);
		expect(result.description).toContain("declare namespace crm");
		expect(result.description).not.toContain(CONNECT_PAYMENT_DENIED);
	});
});

describe("server instructions budget", () => {
	it("keeps the Connect Code Mode instructions to one line", () => {
		const instructions = modernDiscoverInstructions(
			{
				app: { slug: "tedix", name: "Tedix" },
				metadata: { mcpConfig: { codeMode: true } },
			} as never,
			"connect",
			"tedix-unified",
		);
		expect(instructions!.split("\n")).toHaveLength(1);
		expect(instructions).toContain('Default Connect organization: "tedix"');
		expect(instructions).not.toContain("show_deck");
	});

	it("caps long tenant text and keeps platform guidance first", () => {
		const platform = codeModeInstructionParts("connect");
		const { instructions, truncated } = capServerInstructions(
			[...platform, "tenant ".repeat(2_000)],
			"find skills with `discover.search`",
		);
		expect(truncated).toBe(true);
		expect(instructions!.length).toBeLessThanOrEqual(
			MAX_SERVER_INSTRUCTIONS_CHARS,
		);
		for (const part of platform) expect(instructions).toContain(part);
	});
});
