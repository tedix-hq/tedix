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
const organizationInfo = (organizationId: string) => ({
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
});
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
	label: "Choose the draft",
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

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "tedix-needs-you-"));
	directories.push(dir);
	let cards = [card(1)];
	let org = organizationId;
	const calls: string[][] = [];
	const outputs: string[] = [];
	const deps: HookDeps = {
		env: { TEDIX_CONFIG_DIR: dir },
		cwd: process.cwd(),
		stdin: JSON.stringify({ session_id: session, source: "startup" }),
		write: (line) => outputs.push(line),
		read: async (args) => {
			calls.push(args);
			if (args.includes("show")) return { ...binding };
			if (args.includes("auth")) return auth;
			if (args.includes(ORGANIZATION_PROBE)) return organizationInfo(org);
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
					data: [
						{
							organizationId: org,
							organizationSlug: org === organizationId ? "fictional" : "other",
						},
					],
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
	return {
		deps,
		dir,
		calls,
		outputs,
		cards: (value: DeckCard[]) => {
			cards = value;
		},
		org: (value: string) => {
			org = value;
		},
		read: (target = binding, user = auth) =>
			needsYou(
				deps,
				target,
				user,
				["-w", target.workspace, "--organization", target.organization],
				session,
			),
	};
}

test("at most three ranked cards and five lines fit 1800 UTF-8 bytes; secrets and private bodies stay out", async () => {
	const f = fixture();
	f.cards(
		Array.from({ length: 8 }, (_, n) => ({
			...card(n),
			label: `token=supersecretvalue123\n${"🛰️".repeat(500)}`,
		})),
	);
	const block = (await f.read())!.text;
	expect(block.match(/- Ask:/g)!.length).toBeLessThanOrEqual(3);
	expect(block.split("\n").length).toBeLessThanOrEqual(5);
	expect(Buffer.byteLength(block)).toBeLessThanOrEqual(1800);
	expect(block).toContain("[redacted]");
	expect(block).not.toContain("supersecretvalue123");
	expect(block).not.toContain("Private");
});
