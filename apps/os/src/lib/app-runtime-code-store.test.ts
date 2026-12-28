import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import {
	clearAppRuntimeCodeStore,
	knownAppRuntimeFiles,
	loadAppRuntimeCode,
} from "./app-runtime-code-store";

const files = { "client.js": "render()", "server.js": "export {}" };

async function sha256(text: string) {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(text),
	);
	return Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
}

function fakeCaches() {
	const entries = new Map<string, string>();
	const url = (key: string | Request) =>
		new URL(typeof key === "string" ? key : key.url, "https://os.test").href;
	const cache = {
		keys: async () => [...entries.keys()].map((href) => ({ url: href })),
		match: async (key: string) =>
			entries.has(url(key)) ? new Response(entries.get(url(key))) : undefined,
		put: async (key: string, response: Response) => {
			entries.set(url(key), await response.text());
		},
		delete: async (key: string | Request) => entries.delete(url(key)),
	};
	return { entries, caches: { open: async () => cache } };
}

describe("app files kept by content hash", () => {
	let store: ReturnType<typeof fakeCaches>;
	beforeEach(() => {
		store = fakeCaches();
		vi.stubGlobal("caches", store.caches);
	});
	afterEach(async () => {
		await clearAppRuntimeCodeStore();
		vi.unstubAllGlobals();
	});

	const code = async (withFiles: boolean) => ({
		revisionId: "00000000-0000-4000-8000-000000000001",
		revision: 1,
		filesSha256: await sha256(JSON.stringify(files)),
		...(withFiles ? { files } : {}),
		codeLength: 17,
		createdAt: "2026-11-11T00:00:00.000Z",
	});

	it("downloads again when the stored copy no longer matches its hash", async () => {
		const full = await code(true);
		store.entries.set(
			`https://os.test/app-files/${full.filesSha256}`,
			JSON.stringify({ "client.js": "tampered()" }),
		);
		const read = vi.fn(async (known: string[] | undefined) => ({
			code: known ? await code(false) : full,
		}));
		expect((await loadAppRuntimeCode(read)).code?.files).toEqual(files);
		expect(read).toHaveBeenCalledTimes(2);
		expect(read).toHaveBeenNthCalledWith(1, [full.filesSha256]);
		expect(read).toHaveBeenLastCalledWith(undefined);
	});

	it("opens verified files while the disk write is still pending", async () => {
		const full = await code(true);
		const cache = await store.caches.open();
		const write = Promise.withResolvers<void>();
		const put = vi.spyOn(cache, "put").mockReturnValue(write.promise);
		try {
			const result = await loadAppRuntimeCode(async () => ({ code: full }));
			expect(put).toHaveBeenCalledOnce();
			expect(result.code?.files).toEqual(files);
			expect(await knownAppRuntimeFiles()).toContain(full.filesSha256);
		} finally {
			write.resolve();
		}
	});

	it("forgets every stored file on sign-out, in memory and on disk", async () => {
		const full = await code(true);
		await loadAppRuntimeCode(async () => ({ code: full }));
		const deleted: string[] = [];
		vi.stubGlobal("caches", {
			...store.caches,
			delete: async (name: string) => {
				deleted.push(name);
				store.entries.clear();
				return true;
			},
		});
		await clearAppRuntimeCodeStore();
		expect(deleted).toEqual(["tedix-app-files-v1"]);
		expect(await knownAppRuntimeFiles()).toEqual([]);
		vi.stubGlobal("caches", undefined);
		await loadAppRuntimeCode(async () => ({ code: full }));
		await clearAppRuntimeCodeStore();
		expect(await knownAppRuntimeFiles()).toEqual([]);
	});
});
