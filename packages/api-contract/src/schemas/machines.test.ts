import { expect, it } from "vite-plus/test";
import { z } from "zod";
import { ReportDispatcherHealthInputSchema } from "./dispatcher-health";
import {
	ClaimMachineToolCallsInputSchema,
	MACHINE_TOOL_INPUT_SCHEMAS,
} from "./machines";

it("accepts an ordinary hostname through the published JSON schema", () => {
	// The CLI checks its input against the tool's JSON schema, which carries a
	// pattern's source without its flags.
	const published = (schema: z.ZodType) =>
		z.fromJSONSchema(
			z.toJSONSchema(schema, { io: "input" }) as Parameters<
				typeof z.fromJSONSchema
			>[0],
		);
	const claim = published(ClaimMachineToolCallsInputSchema);
	for (const machineName of ["build-mac-2", "Mac"])
		expect(
			claim.safeParse({ reporterId: "runner-1", machineName, limit: 5 })
				.success,
		).toBe(true);
	expect(
		claim.safeParse({
			reporterId: "runner-1",
			machineName: "a\u0007b",
			limit: 5,
		}).success,
	).toBe(false);
	expect(
		published(ReportDispatcherHealthInputSchema).safeParse({
			reporterId: "runner-1",
			executor: "codex",
			lane: "primary",
			running: true,
			observedAt: "2026-11-19T22:00:00.000Z",
			lastAdmissionAt: null,
			topReason: null,
			machineName: "build-mac-2",
			machineTools: [],
		}).success,
	).toBe(true);
});

it("publishes machine tool patterns that model providers can compile", () => {
	// Providers compile a published pattern without the `u` flag and reject
	// Unicode property escapes, which failed every tedi turn that offered the tool.
	const patterns = JSON.stringify(
		Object.values(MACHINE_TOOL_INPUT_SCHEMAS).map((schema) =>
			z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }),
		),
	).match(/"pattern":"(?:[^"\\]|\\.)*"/g);
	expect(patterns?.length).toBeGreaterThan(0);
	for (const pattern of patterns ?? [])
		expect(pattern).not.toMatch(/\\\\[pP]\{/);
	const findFiles = z.fromJSONSchema(
		z.toJSONSchema(MACHINE_TOOL_INPUT_SCHEMAS.find_files, {
			io: "input",
		}) as Parameters<typeof z.fromJSONSchema>[0],
	);
	expect(findFiles.safeParse({ pattern: "*.ts" }).success).toBe(true);
	for (const pattern of ["src/*.ts", "a\u0007b"])
		expect(findFiles.safeParse({ pattern }).success).toBe(false);
});
