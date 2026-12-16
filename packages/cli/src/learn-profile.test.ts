import { describe, expect, it } from "bun:test";
import { publicText } from "./learn-profile-digest";
import { publishDocSource } from "./learn-profile-document";

describe("profile summaries", () => {
	it("removes contact details and secrets while preserving dates and short numbers", () => {
		const secret = "AcmeFakeToken0123456789".repeat(3);
		const text = publicText(
			`mara@example.test +49 151 2345 6789 ${secret} 2026-03-01 42`,
		);
		for (const privateText of [
			"mara@example.test",
			"+49 151 2345 6789",
			secret,
		])
			expect(text).not.toContain(privateText);
		expect(text).toContain("2026-03-01");
		expect(text).toContain("42");
	});
});

describe("publishDocSource", () => {
	function run(existing: Record<string, unknown> | null) {
		const calls: Array<[string, Record<string, unknown>]> = [];
		const record =
			(name: string, result: (input: Record<string, unknown>) => unknown) =>
			async (input: Record<string, unknown>) => {
				calls.push([name, input]);
				return result(input);
			};
		const os = {
			list_os_workspaces: record("list", () => ({
				items: existing ? [existing] : [],
			})),
			create_os_workspace: record("create", (input) => ({
				workspace: { id: "ws-new", ...input },
			})),
			update_os_workspace: record("update", (input) => ({
				workspace: { ...existing, ...input },
			})),
			create_os_output: record("output", () => ({ output: { id: "out-1" } })),
		};
		const user = { get_mine: async () => ({ id: "member-robin" }) };
		const source = publishDocSource({
			spaceName: "Robin",
			blocks: [],
		});
		const program = new Function(
			"os",
			"organizations",
			`return (${source})();`,
		);
		return { calls, result: program(os, user) as Promise<unknown> };
	}

	it("makes an existing org-visible space private and renames it", async () => {
		const { calls, result } = run({
			id: "ws-old",
			name: "Robin (personal)",
			visibility: "org",
			description: "(tedix learn personal space for member-robin)",
		});
		await expect(result).resolves.toMatchObject({ workspaceId: "ws-old" });
		expect(
			calls.filter(([name]) => name === "update").map(([, i]) => i),
		).toEqual([
			{ workspaceId: "ws-old", visibility: "private" },
			{ workspaceId: "ws-old", name: "Robin" },
		]);
	});
});
