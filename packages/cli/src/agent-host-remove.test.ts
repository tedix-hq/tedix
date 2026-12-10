import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pruneTedixHooks } from "./agent-host-remove";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});
const folder = () => {
	const root = mkdtempSync(join(tmpdir(), "tedix-remove-"));
	roots.push(root);
	return root;
};
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));

describe("removing Tedix from an agent", () => {
	it("takes only Tedix's hooks out of a hooks file and keeps the person's own", () => {
		const path = join(folder(), "hooks.json");
		writeFileSync(
			path,
			JSON.stringify({
				hooks: {
					SessionStart: [
						{
							hooks: [
								{
									type: "command",
									command: "/Users/a/.local/bin/tedix hooks session-start",
								},
							],
						},
					],
					Stop: [
						{
							hooks: [
								{ type: "command", command: "tedix hooks capture-stop" },
								{ type: "command", command: "say done" },
							],
						},
					],
				},
				other: true,
			}),
		);
		expect(pruneTedixHooks(path)).toBe(true);
		expect(json(path)).toEqual({
			hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }] },
			other: true,
		});
		expect(pruneTedixHooks(path)).toBe(false);
	});
});
