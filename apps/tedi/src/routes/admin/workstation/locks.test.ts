import { describe, expect, it } from "vite-plus/test";
import { detectedWorkstationOperationLock } from "./locks";

describe("workstation deploy lock", () => {
	it.each([
		"bunx wrangler deploy --env production",
		"cf deploy --mode production --prebuilt",
		"bun run deploy:production",
	])("locks %s as a deploy", (command) => {
		expect(detectedWorkstationOperationLock(command, false)).toBe("deploy");
	});
});

describe("package manager mutation detection", () => {
	it.each([
		"bun remove zod",
		"npm uninstall zod",
		"yarn remove zod",
		"corepack pnpm add zod",
		"pnpm -F @tedix/api add zod",
		"npm -w apps/api install zod",
		"cd app && pnpm --filter=@tedix/api add zod",
	])("locks %s as a package install", (command) => {
		expect(detectedWorkstationOperationLock(command, false)).toBe(
			"package_install",
		);
	});

	it("does not lock read-only package manager commands", () => {
		expect(detectedWorkstationOperationLock("bun run test", false)).toBeNull();
		expect(
			detectedWorkstationOperationLock("npm -w apps/api ls", false),
		).toBeNull();
	});
});
