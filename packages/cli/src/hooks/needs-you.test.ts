import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeckCard } from "@tedix/api-contract/schemas/attention";
import { needsYou } from "./needs-you";
import type { HookDeps } from "./hook-io";
import { ORGANIZATION_PROBE } from "./hook-organization";

const organizationId = "11111111-1111-4111-8111-111111111111";
const session = "22222222-2222-4222-8222-222222222222";
const organizationInfo = {
	structuredContent: {
		nativeContext: {
			version: 1,
			surface: "mcp-gateway",
			appId: "fixture",
			appSlug: "fixture",
			organizationId,
			actor: { authType: "oauth" },
			nativeTransportAvailable: true,
		},
	},
};
const binding = {
	status: "bound",
	workspace: "fictional",
	org: "org_fictional",
	organization: "org_fictional",
	mcpUrl: "https://fictional.example.invalid/mcp",
	root: process.cwd(),
	projectId: organizationId,
};
const auth = {
	workspace: binding.workspace,
	mcpUrl: binding.mcpUrl,
	wouldUse: "stored-login",
	storedLogin: {
		loginId: "fictional-user",
		org: binding.org,
		accessToken: { selectedOrganizations: [binding.org] },
	},
};
const card = (n: number): DeckCard => ({
	id: `factory:${organizationId}:${n}`,
	kind: "factory",
	label: `Choose draft ${n} token=supersecretvalue123\n${"🛰️".repeat(500)}`,
	project: "Example",
	urgency: "today",
	decision: null,
	source: `/work?tab=needs-you&type=decisions#card=${encodeURIComponent(`factory:${organizationId}:${n}`)}`,
	requestedAt: "2026-10-19T12:00:00Z",
	dueAt: null,
	score: 100 - n,
	factory: {
		outputId: organizationId,
		sourceIndex: 0,
		rowIndex: n,
		revision: 1,
		draft: "Private draft excluded",
		why: "The review window closes today",
		sourceText: "Private source excluded",
	},
});
const directories: string[] = [];
afterEach(() => {
	for (const dir of directories.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

test("card summaries fit the card, line and UTF-8 byte limits without exposing secrets or private bodies", async () => {
	const dir = mkdtempSync(join(tmpdir(), "tedix-needs-you-"));
	directories.push(dir);
	const cards = Array.from({ length: 8 }, (_, n) => card(n));
	const deps: HookDeps = {
		env: { TEDIX_CONFIG_DIR: dir },
		cwd: process.cwd(),
		stdin: "",
		write: () => {},
		read: async (args) => {
			if (args.includes(ORGANIZATION_PROBE)) return organizationInfo;
			if (args.some((arg) => arg.includes("search_native_tools")))
				return {
					structuredContent: {
						results: [
							{
								authorized: true,
								callable: "fictional.list_all_mine",
								schemaFreshness: { sourceRef: "organizations/listAllMine" },
							},
						],
					},
				};
			if (args.some((arg) => arg.includes("fictional.list_all_mine")))
				return {
					data: [{ organizationId, organizationSlug: "fictional" }],
				};
			if (args.includes("deck"))
				return {
					cards,
					count: cards.length,
					complete: true,
					observedAt: "2026-10-19T12:00:00Z",
				};
			throw new Error("Unrelated source unavailable");
		},
	};
	const result = await needsYou(
		deps,
		binding,
		auth,
		["-w", binding.workspace, "--organization", binding.organization],
		session,
	);
	const block = result!.text;
	const shown = block.match(/Choose draft \d+/g) ?? [];
	expect(shown.length).toBeGreaterThan(0);
	expect(shown.length).toBeLessThanOrEqual(3);
	expect(block.split("\n").length).toBeLessThanOrEqual(5);
	expect(Buffer.byteLength(block)).toBeLessThanOrEqual(1800);
	expect(block).not.toContain("supersecretvalue123");
	expect(block).not.toContain("Private");
});
