import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";
import {
	jsonShapeMetrics,
	safeErrorClassification,
	safeErrorMetadata,
	safeExceptionTopology,
	safeIssuePaths,
} from "./safe-log-metadata";

describe("safeExceptionTopology", () => {
	it("retains causes but excludes credential and arbitrary exception text", () => {
		const error = new Error("sk_live_secret in request", {
			cause: new TypeError("DSR=refresh-secret"),
		});
		error.name = "sk_live_custom_name";
		Object.assign(error, { code: "42804" });

		const topology = safeExceptionTopology(error);
		expect(topology).toEqual({
			type: "UnknownThrown",
			cause: { type: "TypeError" },
		});
		expect(JSON.stringify(topology)).not.toMatch(
			/sk_live|DSR=|message|stack|code/,
		);
	});

	it("retains only a valid SQLSTATE from Postgres error diagnostics", () => {
		const error = Object.assign(new Error("private value in message"), {
			name: "PostgresError",
			code: "42804",
			detail: "private value in detail",
		});

		expect(safeExceptionTopology(error)).toEqual({
			type: "PostgresError",
			sqlState: "42804",
		});
		error.code = "private value in code";
		expect(safeExceptionTopology(error)).toEqual({ type: "PostgresError" });
	});
});

describe("safeErrorMetadata", () => {
	it("hashes the message and classifies a D1 cause with fixed phrases only", async () => {
		const cause = new Error(
			"D1_ERROR: Network connection lost. Attempted query: select secret_col from users where token = 'sk_live_abc'",
		);
		const error = new Error(
			"Failed query: select secret_col from users where token = ?\nparams: sk_live_abc",
			{ cause },
		);
		error.name = "DrizzleQueryError";

		const metadata = await safeErrorMetadata(error);

		expect(JSON.stringify(metadata)).not.toContain("sk_live_abc");
		expect(JSON.stringify(metadata)).not.toContain("secret_col");
		expect(metadata.cause).toMatchObject({
			valueRedacted: true,
			messageClass: ["D1_ERROR", "Network connection lost"],
		});
	});

	it("records field paths of a bare ZodError without its values", async () => {
		const result = z
			.object({ contract: z.object({ version: z.literal(1) }).strict() })
			.safeParse({ contract: { version: 1, secretKey: "sk_live_abc" } });
		const metadata = await safeErrorMetadata(result.error);
		expect(metadata.fieldPaths).toEqual(["contract"]);
		expect(JSON.stringify(metadata)).not.toContain("sk_live_abc");
	});

	it("normalizes every array index in validation paths", async () => {
		const result = z
			.object({ items: z.array(z.object({ tags: z.array(z.string()) })) })
			.safeParse({ items: [{ tags: ["valid", 42] }] });
		if (result.success) throw new Error("Expected the invalid tag to fail");

		expect(safeIssuePaths(result.error.issues)).toEqual(["items[].tags[]"]);
		expect((await safeErrorMetadata(result.error)).fieldPaths).toEqual([
			"items[].tags[]",
		]);
	});
});

describe("safeErrorClassification", () => {
	it("excludes dynamic error contents and redacts non-Error values", () => {
		const error = new Error("private query params secret-token", {
			cause: new Error(
				"D1_ERROR: UNIQUE constraint failed: private-column secret-value [code: 7500]",
			),
		});
		error.name = "private-name";
		const result = safeErrorClassification(error);
		expect(result.causeChain?.[0].messageClass).toContain(
			"UNIQUE constraint failed",
		);
		expect(JSON.stringify(result)).not.toMatch(
			/private|secret|sha256|query|params/,
		);
		expect(
			safeErrorClassification({ message: "malformed JSON secret" }),
		).toEqual({});
	});
});

describe("jsonShapeMetrics", () => {
	it("counts shape without retaining keys or values", () => {
		const shape = jsonShapeMetrics({
			secretKey: "sk_live_value",
			nested: { list: [1, { deep: true }] },
		});
		expect(shape).toEqual({
			topLevelKeys: 2,
			keys: 4,
			nodes: 7,
			maxDepth: 5,
			bytes: 65,
		});
		expect(JSON.stringify(shape)).not.toMatch(/secretKey|sk_live|deep/);
	});
});
