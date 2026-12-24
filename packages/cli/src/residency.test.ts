import { expect, spyOn, test } from "bun:test";
import { runResidencyCommand } from "./residency";

test("residency show gives update guidance when an expected field is missing", async () => {
	const stderr = spyOn(console, "error").mockImplementation(() => {});
	try {
		const exitCode = await runResidencyCommand({
			client: {
				runCode: async () => ({
					mode: "eu",
					version: 1,
					updatedAt: null,
					updatedBy: null,
				}),
			},
			json: false,
			positionals: ["show"],
		});
		expect(exitCode).toBe(1);
		expect(stderr).toHaveBeenCalledWith(expect.stringContaining("revision"));
		expect(stderr).toHaveBeenCalledWith(
			expect.stringContaining("tedix update"),
		);
	} finally {
		stderr.mockRestore();
	}
});
