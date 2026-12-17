import { expect, spyOn, test } from "bun:test";
import * as auth from "./auth-resolve";
import { runGatewayCommand } from "./cli-main";

test.each([
	["--limit", "101", "--limit must be 1 to 100"],
	["--limit", "0", "--limit must be 1 to 100"],
	["--offset", "0x10", "--offset must be a whole number, used with list"],
	["--offset", "1e2", "--offset must be a whole number, used with list"],
	["--offset", " ", "--offset must be a whole number, used with list"],
])(
	"members list rejects %s %j before gateway authentication",
	async (flag, value, message) => {
		const argv = process.argv;
		const exitCode = process.exitCode;
		const resolveAuth = spyOn(auth, "resolveAuth").mockRejectedValue(
			new Error("Unexpected authentication"),
		);
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			process.argv = [...argv.slice(0, 2), "members", "list", flag, value];
			await runGatewayCommand();
			expect(process.exitCode).toBe(2);
			expect(error).toHaveBeenCalledWith(message);
			expect(resolveAuth).not.toHaveBeenCalled();
		} finally {
			process.argv = argv;
			process.exitCode = exitCode ?? 0;
			error.mockRestore();
			resolveAuth.mockRestore();
		}
	},
);
