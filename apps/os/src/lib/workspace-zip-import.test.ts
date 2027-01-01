import { BlobWriter, TextReader, ZipWriter } from "@zip.js/zip.js";
import { WORKSPACE_FILE_MAX_BYTES } from "@tedix/api-contract/schemas/workspace-files";
import { describe, expect, it } from "vite-plus/test";
import { readWorkspaceZip } from "./workspace-zip-import";

describe("workspace ZIP import", () => {
	it("keeps folder paths and names entries that cannot be imported", async () => {
		const writer = new ZipWriter(new BlobWriter(), { useWebWorkers: false });
		await writer.add(
			"Drive/Plans/notes.txt",
			new TextReader("Fictional notes."),
		);
		await writer.add("Drive/.DS_Store", new TextReader("Metadata"));
		await writer.add("../outside.txt", new TextReader("Unsafe"));
		await writer.add("/absolute.txt", new TextReader("Unsafe"));
		await writer.add("C:\\outside.txt", new TextReader("Unsafe"));
		await writer.add("Drive/link", new TextReader("../outside.txt"), {
			unixMode: 0o120777,
		});
		await writer.add("Drive/Empty/", undefined, { directory: true });
		const archive = new File([await writer.close()], "Drive.zip");

		const { files, skipped } = await readWorkspaceZip(archive);
		expect(files).toHaveLength(1);
		expect(files[0]?.folderPath).toBe("Drive/Plans");
		expect(files[0]?.file.name).toBe("notes.txt");
		expect(await files[0]?.file.text()).toBe("Fictional notes.");
		expect(skipped).toEqual([
			{ path: "Drive/.DS_Store", reason: "Hidden or system file." },
			{ path: "../outside.txt", reason: "Unsafe path." },
			{ path: "/absolute.txt", reason: "Unsafe path." },
			{ path: "C:\\outside.txt", reason: "Unsafe path." },
			{ path: "Drive/link", reason: "Symbolic link." },
			{ path: "Drive/Empty", reason: "Folder has no files to import." },
		]);
	});

	it("skips an oversized entry before reading it and caps the number of uploads", async () => {
		const writer = new ZipWriter(new BlobWriter(), { useWebWorkers: false });
		await writer.add("huge.txt", new TextReader("Size set below."));
		for (let index = 0; index <= 100; index++)
			await writer.add(`file-${index}.txt`, new TextReader("Sample"));
		const bytes = await (await writer.close()).arrayBuffer();
		const view = new DataView(bytes);
		// The first record in the central directory claims an oversized file.
		const centralDirectoryOffset = view.getUint32(bytes.byteLength - 6, true);
		view.setUint32(
			centralDirectoryOffset + 24,
			WORKSPACE_FILE_MAX_BYTES + 1,
			true,
		);

		const { files, skipped } = await readWorkspaceZip(
			new File([bytes], "Drive.zip"),
		);
		expect(files).toHaveLength(100);
		expect(skipped).toEqual([
			{ path: "huge.txt", reason: "This import can unpack up to 200 MiB." },
			{
				path: "file-100.txt",
				reason: "This import can upload up to 100 files.",
			},
		]);
	});
});
