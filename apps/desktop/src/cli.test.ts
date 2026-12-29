/// <reference types="bun-types" />
import { expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";

const fetch = mock(async (_url: string): Promise<Response> => new Response());
mock.module("electron", () => ({
	app: {},
	dialog: {},
	net: { fetch },
	Notification: class {},
	shell: {},
}));

/** The copy in use; the one inside the app stays 1.2.4, as in a real app. */
let have = "1.2.4";
const install = mock(async () => {});
const cliInstall = await import("./cli-install");
mock.module("./cli-install", () => ({
	...cliInstall,
	bundled: () => import.meta.path,
	install,
	linkedToApp: () => true,
	staged: () => "installed",
	versionOf: async (path: string) => (path === "installed" ? have : "1.2.4"),
}));
const runnerState = await import("./runner-state");
mock.module("./runner-state", () => ({
	...runnerState,
	supervisorWatchesUpdates: () => true,
}));

const { cliProgress, fetchRelease, lookForCliUpdate, updateCli } =
	await import("./cli");

const version = "1.2.3";
const asset = `tedix-${version}-${process.platform === "linux" ? "linux" : "darwin"}-${process.arch === "arm64" ? "arm64" : "x64"}`;
const binary = Buffer.from("tedix binary");
const sha256 = createHash("sha256").update(binary).digest("hex");
const sums = `${sha256} *${asset}\n`;

test.each([
	{ name: "SHA256SUMS", chunkBytes: 1024, chunksAtLimit: 64 },
	{ name: asset, chunkBytes: 1024 * 1024, chunksAtLimit: 300 },
])(
	"rejects and cancels an oversized $name stream",
	async ({ name, chunkBytes, chunksAtLimit }) => {
		const chunk = new Uint8Array(chunkBytes);
		const cancel = mock(() => {});
		let pulls = 0;
		const body = new ReadableStream(
			{
				pull(controller) {
					pulls += 1;
					if (pulls > chunksAtLimit + 1) {
						controller.close();
						return;
					}
					controller.enqueue(chunk);
				},
				cancel,
			},
			{ highWaterMark: 0 },
		);
		fetch.mockImplementation(async (url) =>
			url.endsWith(`/${name}`) ? new Response(body) : new Response(sums),
		);

		await expect(fetchRelease(version)).rejects.toThrow(/size limit/i);
		expect(pulls).toBe(chunksAtLimit + 1);
		expect(cancel).toHaveBeenCalled();
	},
);

test("accepts a SHA256SUMS response at the limit and verifies the binary", async () => {
	fetch.mockImplementation(async (url) =>
		url.endsWith("/SHA256SUMS")
			? new Response(sums.padEnd(64 * 1024))
			: new Response(binary),
	);

	await expect(fetchRelease(version)).resolves.toEqual(binary);
});

// Order matters: the module remembers the last look at the release list.
test("says the tool is the newest only after a check that worked", async () => {
	const publish = () =>
		fetch.mockImplementation(async () => Response.json({ version: "1.2.3" }));
	const offline = () =>
		fetch.mockImplementation(async () => {
			throw new Error("offline");
		});
	const update = async () => {
		await updateCli();
		return cliProgress().last;
	};
	const failed = {
		ok: false,
		text: expect.stringContaining("Could not check"),
	};

	offline();
	await lookForCliUpdate();
	expect(await update()).toMatchObject(failed);

	publish();
	await lookForCliUpdate();
	expect(await update()).toMatchObject({
		ok: true,
		text: "Version 1.2.4 is the newest command-line tool.",
	});

	// The version cached from that check no longer proves anything.
	offline();
	await lookForCliUpdate();
	expect(await update()).toMatchObject(failed);
	expect(install).not.toHaveBeenCalled();

	// A newer copy inside the app needs no release list.
	have = "1.2.3";
	// Agent work started here during an update without a click: nothing changes.
	await updateCli(async () => false);
	expect(install).not.toHaveBeenCalled();
	expect(await update()).toMatchObject({
		ok: true,
		text: expect.stringContaining("Updated to 1.2.4"),
	});
});
