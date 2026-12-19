import { describe, expect, it } from "vite-plus/test";
import type { AgentRuntimeConformanceHarness } from "./conformance-harness";

export function describeBindingsConformance(
	harness: AgentRuntimeConformanceHarness,
	fresh: () => string,
): void {
	describe("bindings", () => {
		it("describes a binding with its whole declaration in one call", async () => {
			const text = await harness.withRuntime(fresh(), async ({ bindings }) => {
				bindings.register({
					name: "MAILBOX",
					description: "The workspace's mailbox.",
					declaration:
						"interface Mailbox {\n  send(to: string, body: string): Promise<void>;\n}",
					stub: {},
				});
				return bindings.describe("MAILBOX");
			});
			expect(text).toContain("Binding: MAILBOX");
			expect(text).toContain("The workspace's mailbox.");
			expect(text).toContain("send(to: string, body: string): Promise<void>;");
		});

		it("names the registered bindings when one is unknown", async () => {
			await expect(
				harness.withRuntime(fresh(), async ({ bindings }) => {
					bindings.register({
						name: "KNOWN",
						description: "A binding.",
						declaration: "type Known = {}",
						stub: {},
					});
					return bindings.describe("MISSING");
				}),
			).rejects.toThrow(/MISSING.*KNOWN/s);
		});

		it("rejects names the sandbox could not use safely", async () => {
			const outcomes = await harness.withRuntime(
				fresh(),
				async ({ bindings }) => {
					const attempt = (name: string) => {
						try {
							bindings.register({
								name,
								description: "x",
								declaration: "type X = {}",
								stub: {},
							});
							return "accepted";
						} catch (error) {
							return error instanceof Error ? error.message : String(error);
						}
					};
					return [
						attempt("lowercase"),
						attempt("__PROTO__"),
						attempt("HAS_OWN_PROPERTY".toLowerCase()),
						attempt("OK_1"),
					];
				},
			);
			expect(outcomes[0]).toMatch(/must match/);
			expect(outcomes[1]).toMatch(/must match/);
			expect(outcomes[2]).toMatch(/must match/);
			expect(outcomes[3]).toBe("accepted");
		});

		it("lists a catalog of every binding", async () => {
			const catalog = await harness.withRuntime(
				fresh(),
				async ({ bindings }) => {
					bindings.register({
						name: "B_ONE",
						description: "First.",
						declaration: "type One = {}",
						stub: {},
					});
					bindings.register({
						name: "A_TWO",
						description: "Second.",
						declaration: "type Two = {}",
						stub: {},
					});
					return {
						text: bindings.catalog(),
						names: bindings.list().map((b) => b.name),
					};
				},
			);
			expect(catalog.names).toEqual(
				["A_TWO", "B_ONE", harness.adderBinding].sort((a, b) =>
					a.localeCompare(b),
				),
			);
			expect(catalog.text).toContain("env.A_TWO: Second.");
			expect(catalog.text).toContain("env.B_ONE: First.");
		});
	});
}
