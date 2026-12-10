import { describe, expect, it } from "vite-plus/test";
import { checkMigrationSuite } from "./check-migration-suite";

describe("migration suite", () => {
	it("waits for the remaining checks after a launch error", async () => {
		let finish!: (code: number) => void;
		let index = 0;
		let finished = false;
		const result = checkMigrationSuite(async () => {
			if (index++ === 0) throw new Error("executable missing");
			if (index === 4)
				return new Promise<number>((resolve) => {
					finish = resolve;
				});
			return 0;
		}).then((code) => {
			finished = true;
			return code;
		});
		await Promise.resolve();
		expect(finished).toBe(false);
		finish(0);
		expect(await result).toBe(1);
	});
});
