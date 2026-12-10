import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vite-plus/test";
import { callSidebarTool, resolveSidebarTool } from "./sidebar-tools";

const envelope = (result: unknown) => ({ structuredContent: { result } });
const row = {
	tool: "show_deck",
	organization: "maple",
	authorized: true,
	annotations: { readOnlyHint: true },
	callable: "maple_tedix.show_deck",
};
const HOSTILE =
	'"; throw new Error("escaped"); // ` ${escape()} </script>\u2028\u2029';

it.each([
	[{ ...row, annotations: { readOnlyHint: false } }],
	[{ ...row, authorized: false }],
	[{ ...row, organization: "other" }],
	[row, row],
	[{ ...row, callable: "bad();steal()" }],
])(
	"refuses a write tool on tab open, or a denied, cross-organization, ambiguous or invalid callable",
	async (...results) => {
		const call = vi.fn().mockResolvedValue(envelope({ results }));
		await expect(
			resolveSidebarTool(call, "maple", "show_deck", { readOnly: true }),
		).rejects.toThrow("unavailable");
	},
);

it("keeps the discovery query and filters inside Code Mode literals", async () => {
	const match = { ...row, tool: HOSTILE, organization: HOSTILE };
	const call = vi.fn(async (_name: string, args: Record<string, unknown>) => {
		const code = String(args.code);
		expect(code).not.toContain("</script>");
		expect(code).not.toMatch(/[\u2028\u2029]/);
		return envelope(
			await runInNewContext(`(${code})()`, {
				discover: {
					search: async (input: unknown) => {
						expect(input).toEqual({
							query: HOSTILE,
							organization: HOSTILE,
							limit: 100,
							detail: "full",
						});
						return [match, { ...match, organization: "other" }];
					},
				},
			}),
		);
	});
	expect(await resolveSidebarTool(call, HOSTILE, HOSTILE)).toBe(row.callable);
});

it("keeps sidebar action arguments inside a Code Mode literal", async () => {
	const args = { body: HOSTILE };
	const call = vi.fn(async (_name: string, input: Record<string, unknown>) => {
		const code = String(input.code);
		expect(code).not.toContain("</script>");
		return envelope(
			await runInNewContext(`(${code})()`, {
				maple_tedix: { show_deck: async (value: unknown) => value },
			}),
		);
	});
	expect(await callSidebarTool(call, row.callable, args)).toEqual(args);
});
