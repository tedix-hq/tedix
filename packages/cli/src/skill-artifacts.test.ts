import { expect, it, spyOn } from "bun:test";
import { mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseOptions } from "./options";
import { runSkillCommand } from "./skill";
import type { SkillContext } from "./skill-context";

it("lists every artifact page and saves exact contents to their run-relative paths", async () => {
	const runId = "7150dfae-74ac-46f0-bf27-3429892da514";
	const scratch = await mkdtemp(join(tmpdir(), "tedix-artifacts-"));
	const destination = join(scratch, "my artifacts");
	const { command, options } = parseOptions([
		"skill",
		"artifacts",
		runId,
		"--save",
		destination,
		"--json",
	]);
	expect(command).toBe("skill");
	const path = "outputs/x:result.json";
	const localPath =
		process.platform === "win32" ? "outputs/x%3Aresult.json" : path;
	const contents: Record<string, string> = {
		"empty.txt": "",
		[path]: '{"text":"你好"}\n',
	};
	const artifacts = Object.entries(contents).map(([path, body]) => ({
		path,
		sizeBytes: Buffer.byteLength(body),
		mimeType: path.endsWith(".json") ? "application/json" : "text/plain",
	}));
	const offsets: number[] = [];
	const requested: string[] = [];
	let failDownload = false;
	const tools = {
		list_run_artifacts: (input: { runId: string; offset: number }) => {
			expect(input.runId).toBe(runId);
			offsets.push(input.offset);
			return {
				artifacts: artifacts.slice(input.offset, input.offset + 1),
				nextOffset: input.offset === 0 ? 1 : null,
			};
		},
		get_run_artifact: (input: { runId: string; path: string }) => {
			expect(input.runId).toBe(runId);
			requested.push(input.path);
			if (failDownload && input.path === path)
				throw new Error("Download failed");
			const content = contents[input.path]!;
			return { content, sizeBytes: Buffer.byteLength(content) };
		},
	};
	const ctx: SkillContext = {
		client: {
			runCode: async (source) =>
				new Function("skills", `return (${source})()`)(tools),
			runCodeWithDestructiveApproval: async () => {
				throw new Error("Artifact reads should not request approval");
			},
		},
		color: { enabled: false },
		workspace: "connect",
		flow: {},
		json: options.json,
	};
	const stdout = spyOn(console, "log").mockImplementation(() => {});
	const stderr = spyOn(console, "error").mockImplementation(() => {});
	try {
		expect(options.skillSaveDir).toBe(destination);
		expect(await runSkillCommand(options.prompt!, ctx)).toBe(0);
		expect(requested).toEqual([]);
		expect(
			await runSkillCommand(options.prompt!, {
				...ctx,
				saveDir: options.skillSaveDir,
			}),
		).toBe(0);
		expect(offsets).toEqual([0, 1, 0, 1]);
		expect(requested).toEqual(["empty.txt", path]);
		expect(await readFile(join(destination, localPath), "utf8")).toBe(
			contents[path]!,
		);
		expect(await readFile(join(destination, "empty.txt"), "utf8")).toBe("");
		expect(JSON.parse(stdout.mock.lastCall![0])).toMatchObject({
			runId,
			artifacts,
		});

		await rm(join(destination, "empty.txt"));
		requested.length = 0;
		expect(
			await runSkillCommand(options.prompt!, { ...ctx, saveDir: destination }),
		).toBe(2);
		expect(stderr).toHaveBeenLastCalledWith(
			expect.stringContaining(
				join(destination, localPath).slice(scratch.length),
			),
		);
		expect(requested).toEqual([]);
		await expect(
			readFile(join(destination, "empty.txt")),
		).rejects.toMatchObject({
			code: "ENOENT",
		});
		expect(await readFile(join(destination, localPath), "utf8")).toBe(
			contents[path]!,
		);

		await rm(join(destination, localPath));
		failDownload = true;
		expect(
			await runSkillCommand(options.prompt!, { ...ctx, saveDir: destination }),
		).toBe(2);
		expect(stderr).toHaveBeenLastCalledWith(
			expect.stringMatching(/Download failed\nAlready saved: .*empty\.txt/),
		);
		expect(await readFile(join(destination, "empty.txt"), "utf8")).toBe("");

		await rm(join(destination, "outputs"), { recursive: true });
		await rm(join(destination, "empty.txt"));
		await symlink(
			scratch,
			join(destination, "outputs"),
			process.platform === "win32" ? "junction" : "dir",
		);
		expect(
			await runSkillCommand(options.prompt!, { ...ctx, saveDir: destination }),
		).toBe(2);
		expect(stderr).toHaveBeenLastCalledWith(
			expect.stringContaining("not a directory"),
		);
		await expect(
			readFile(join(scratch, localPath.split("/")[1]!)),
		).rejects.toMatchObject({
			code: "ENOENT",
		});
	} finally {
		stdout.mockRestore();
		stderr.mockRestore();
		await rm(scratch, { recursive: true, force: true });
	}
});
