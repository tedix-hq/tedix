import { describe, expect, test } from "bun:test";
import { resolveCloudflareCliToken } from "./cli-auth";

describe("installation CLI credentials", () => {
	test("redacts command errors including captured output and cause", async () => {
		try {
			await resolveCloudflareCliToken({}, async () => {
				throw Object.assign(new Error("token-secret"), {
					stdout: "token-secret",
					stderr: "token-secret",
				});
			});
			throw new Error("expected rejection");
		} catch (error) {
			expect(String(error)).toContain("Could not read Wrangler");
			expect(String(error)).not.toContain("token-secret");
			expect((error as Error).cause).toBeUndefined();
		}
	});
});
