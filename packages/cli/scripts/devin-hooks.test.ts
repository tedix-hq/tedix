import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { devinHooksSchema } from "./devin-hooks";
import { packageFiles, ROOT } from "./package-plugin";

const read = (path: string) =>
	JSON.parse(readFileSync(join(ROOT, path), "utf8"));

test("Devin discovers only its event-keyed hooks configuration", () => {
	expect(devinHooksSchema.safeParse(read("hooks.json")).success).toBe(true);
	expect(existsSync(join(ROOT, "hooks/hooks.json"))).toBe(false);
});

test("rejects wrappers, unsupported events, and host-specific handler keys", () => {
	const hostHooks = read("config/host-hooks.json");
	expect(devinHooksSchema.safeParse(hostHooks).success).toBe(false);
	expect(devinHooksSchema.safeParse({ StopFailure: [] }).success).toBe(false);
	for (const field of [
		"async",
		"asyncRewake",
		"statusMessage",
		"additionalContextLimit",
	]) {
		expect(
			devinHooksSchema.safeParse({
				Stop: [
					{ hooks: [{ type: "command", command: "true", [field]: true }] },
				],
			}).success,
		).toBe(false);
	}
	expect(
		devinHooksSchema.safeParse({ Stop: [{ matcher: 123, hooks: [] }] }).success,
	).toBe(false);
	expect(
		devinHooksSchema.safeParse({
			Stop: [{ hooks: [{ type: "command", prompt: "wrong" }] }],
		}).success,
	).toBe(false);
});

test("source and packaged manifests register the same Stop handlers per host", () => {
	for (const [manifest, host] of [
		[read(".claude-plugin/plugin.json"), "claude"],
		[read(".codex-plugin/plugin.json"), "openai"],
		[read("plugin.json").extensions["com.openai"], "openai"],
	] as const) {
		const files = packageFiles({ host, local: true });
		const packaged = JSON.parse(
			new TextDecoder().decode(files.get("hooks/hooks.json")),
		);
		expect(read(manifest.hooks).hooks.Stop).toEqual(packaged.hooks.Stop);
	}
});
