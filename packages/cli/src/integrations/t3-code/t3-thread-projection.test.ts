import { mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { sameFolder } from "./t3-thread-projection";

test("a T3 project in a folder macOS protects is matched without opening it", () => {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "t3-home-")));
	// The link is outside Documents; what it points to is never created, so
	// any attempt to open it would also fail.
	symlinkSync(join(home, "Documents", "GitHub"), join(home, "Developer"));
	const opened: string[] = [];
	const real = (path: string) => {
		opened.push(path);
		return path;
	};
	const inDocuments = join(home, "Documents", "GitHub", "app");
	const check = (path: string, root: string) =>
		sameFolder(path, root, home, "darwin", real);

	expect(check(inDocuments, join(home, "code", "app"))).toBe(false);
	expect(check(join(home, "Developer", "app"), join(home, "code", "app"))).toBe(
		false,
	);
	expect(check(join(home, "Developer", "app"), inDocuments)).toBe(true);
	expect(opened).toEqual([]);

	expect(check(join(home, "code", "other"), join(home, "code", "app"))).toBe(
		false,
	);
	expect(opened).toEqual([join(home, "code", "other")]);
});
