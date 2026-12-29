import { afterAll, beforeAll, expect, test } from "bun:test";
import {
	chmod,
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { folderFiles } from "./local-folder-files";

let base = "";
let folder = "";
let files: ReturnType<typeof folderFiles>;

beforeAll(async () => {
	base = await realpath(await mkdtemp(join(tmpdir(), "tedix-folder-")));
	folder = join(base, "Delivery");
	await mkdir(join(folder, "node_modules"), { recursive: true });
	await mkdir(join(folder, "photos"));
	await writeFile(join(base, "outside.txt"), "outside boxes");
	await symlink(join(base, "outside.txt"), join(folder, "link.txt"));
	await symlink(base, join(folder, "up"));
	await writeFile(join(folder, ".env"), "KEY=boxes");
	await symlink(join(folder, ".env"), join(folder, "plain.txt"));
	await writeFile(join(folder, "node_modules/a.js"), "boxes");
	await writeFile(join(folder, ".gitignore"), "*.log\n");
	await writeFile(join(folder, "old.log"), "boxes");
	await writeFile(join(folder, "notes.md"), "one\ntwo boxes\nthree\n");
	await Promise.all(
		Array.from({ length: 250 }, (_, i) =>
			writeFile(join(folder, `photos/${i}.jpg`), ""),
		),
	);
	files = folderFiles(join(base, "changes"));
});
afterAll(() => rm(base, { recursive: true, force: true }));

test("a chat stays inside the chosen folder", async () => {
	for (const path of ["../outside.txt", "link.txt", "up/outside.txt"])
		await expect(files.read(folder, "a", { path })).rejects.toThrow(
			"outside the folder",
		);
	await expect(
		files.change(folder, "a", { path: "up/new.txt", content: "x" }),
	).rejects.toThrow("outside the folder");
	// A link must not hide that this file needs the person's yes.
	await expect(files.read(folder, "a", { path: "plain.txt" })).rejects.toThrow(
		".env",
	);
	const { matches } = await files.search(folder, { text: "boxes" });
	expect(matches).toEqual(["notes.md:2: two boxes"]);
	// What a small model writes when it names the chosen folder itself.
	expect(
		(await files.read(folder, "a", { path: "Delivery/notes.md" })).path,
	).toBe("notes.md");
	const photos = await files.list(folder, { path: "photos" });
	expect(photos.entries).toHaveLength(200);
	expect(photos.note).toContain("200 of 250");
});

test("a change never overwrites what the person did meanwhile", async () => {
	const path = "notes.md";
	const target = join(folder, path);
	await chmod(target, 0o755);
	await expect(
		files.change(folder, "b", { path, content: "x" }),
	).rejects.toThrow("Read it first");
	await files.read(folder, "b", { path });
	await writeFile(target, "one\ntwo boxes\nthree\nmine\n");
	const edit = { path, edits: [{ oldText: "two boxes", newText: "2 boxes" }] };
	await expect(files.change(folder, "b", edit)).rejects.toThrow(
		"changed since",
	);
	await files.read(folder, "b", { path });
	const shown = await files.preview(folder, "b", edit);
	expect(shown.before).toContain("two boxes");
	expect(await readFile(target, "utf8")).toContain("two boxes");
	const first = await files.change(folder, "b", edit);
	expect((await stat(target)).mode & 0o777).toBe(0o755);
	await files.undo(folder, first.changeId);
	expect(await readFile(target, "utf8")).toBe("one\ntwo boxes\nthree\nmine\n");

	await files.read(folder, "b", { path });
	const second = await files.change(folder, "b", edit);
	await writeFile(target, "the person's own text\n");
	await expect(files.undo(folder, second.changeId)).rejects.toThrow(
		"left alone",
	);
	const created = await files.change(folder, "b", {
		path: "new/a.txt",
		content: "x",
	});
	await files.undo(folder, created.changeId);
	expect(await stat(join(folder, "new/a.txt")).catch(() => null)).toBeNull();
});

test.if(process.platform === "darwin")(
	"reads a PDF's text, and a picture or a scan as a smaller picture",
	async () => {
		const sips = (...args: string[]) =>
			Bun.spawnSync(["/usr/bin/sips", ...args], { stdout: "ignore" });
		const line = join(base, "line.txt");
		await writeFile(line, "Three boxes are missing");
		const printed = Bun.spawnSync(["/usr/sbin/cupsfilter", line]).stdout;
		await writeFile(join(folder, "order.pdf"), printed);
		const photo = join(folder, "photo.png");
		sips(
			...["-s", "format", "png", "-z", "2000", "1500"],
			...[join(folder, "order.pdf"), "--out", photo],
		);
		sips("-s", "format", "pdf", photo, "--out", join(folder, "scan.pdf"));

		expect(await files.read(folder, "c", { path: "order.pdf" })).toMatchObject({
			text: expect.stringContaining("Three boxes are missing"),
		});
		const { picture } = (await files.read(folder, "c", {
			path: "photo.png",
		})) as { picture: { data: string } };
		const small = join(base, "small.jpg");
		await writeFile(small, Buffer.from(picture.data, "base64"));
		expect(
			String(Bun.spawnSync(["/usr/bin/sips", "-g", "all", small]).stdout),
		).toContain("pixelHeight: 1200");
		expect(await files.read(folder, "c", { path: "scan.pdf" })).toMatchObject({
			picture: { note: expect.stringContaining("page 1 of 1") },
		});
		await expect(
			files.read(folder, "c", { path: "scan.pdf", page: 2 }),
		).rejects.toThrow("has 1 pages");
	},
	30_000,
);
