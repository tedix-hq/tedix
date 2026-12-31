import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import {
	readWorkspaceFileContent,
	verifyWorkspaceFileSignature,
	workspaceFileSignature,
} from "./workspace-files";

const SECRET = "fictional-local-workspace-file-secret";
const NOW = Date.UTC(2026, 0, 1);
const EXP = NOW / 1000 + 300;
const IDENTITY = [
	"fictional-org",
	"10000000-0000-4000-8000-000000000001",
	"20000000-0000-4000-8000-000000000001",
] as const;
type Identity = readonly [string, string, string];

async function signedUrl(
	action = "read",
	identity: Identity = IDENTITY,
	exp = EXP,
) {
	const url = new URL(
		`/workspace-files/${identity.map(encodeURIComponent).join("/")}`,
		"https://files.example.test",
	);
	url.searchParams.set("exp", String(exp));
	url.searchParams.set(
		"sig",
		await workspaceFileSignature(SECRET, action, ...identity, exp),
	);
	return new URL(url.href);
}

function verify(url: URL, action = "read", identity: Identity = IDENTITY) {
	return verifyWorkspaceFileSignature(SECRET, action, ...identity, url);
}

describe("workspace file signed capabilities", () => {
	beforeEach(() => {
		vi.spyOn(Date, "now").mockReturnValue(NOW);
	});
	afterEach(() => vi.restoreAllMocks());

	it.each([
		["read", "upload:1"],
		["upload:1", "read"],
		["upload:1", "upload:2"],
	])("rejects replay from %s to %s", async (issued, requested) => {
		const url = await signedUrl(issued);
		expect(await verify(url, issued)).toBe(true);
		expect(await verify(url, requested)).toBe(false);
	});

	it.each([
		["organization", 0],
		["workspace", 1],
		["resource", 2],
	] as const)("binds the %s independently", async (_, index) => {
		const url = await signedUrl();
		const changed: [string, string, string] = [...IDENTITY];
		changed[index] += "-other";
		expect(await verify(url)).toBe(true);
		expect(await verify(url, "read", changed)).toBe(false);
	});

	it("rejects a different secret and a changed expiry", async () => {
		const url = await signedUrl();
		expect(
			await verifyWorkspaceFileSignature(
				`${SECRET}-other`,
				"read",
				...IDENTITY,
				url,
			),
		).toBe(false);
		url.searchParams.set("exp", String(EXP + 1));
		expect(await verify(url)).toBe(false);
	});

	it.each([
		["expires now", NOW / 1000, false],
		["expires in 900 seconds", NOW / 1000 + 900, true],
		["expires in 901 seconds", NOW / 1000 + 901, false],
	] as const)(
		"checks a correctly signed expiry that %s",
		async (_, exp, accepted) => {
			expect(await verify(await signedUrl("read", IDENTITY, exp))).toBe(
				accepted,
			);
		},
	);

	it.each(["not-a-number", "", "-1", String(EXP + 0.5)])(
		"rejects malformed expiry %j even with its numeric value signed",
		async (raw) => {
			const url = await signedUrl("read", IDENTITY, Number(raw));
			url.searchParams.set("exp", raw);
			expect(await verify(url)).toBe(false);
		},
	);

	it("rejects missing, truncated and altered signatures", async () => {
		const missing = await signedUrl();
		missing.searchParams.delete("sig");
		expect(await verify(missing)).toBe(false);

		const url = await signedUrl();
		const sig = url.searchParams.get("sig")!;
		for (const changed of [
			"",
			sig.slice(1),
			`${sig}A`,
			(sig[0] === "A" ? "B" : "A") + sig.slice(1),
		]) {
			url.searchParams.set("sig", changed);
			expect(await verify(url)).toBe(false);
		}
	});

	it("does not alias punctuation-separated identity tuples", async () => {
		const issued = ["a/b", "c", "d"] as const;
		const url = await signedUrl("read", issued);
		expect(await verify(url, "read", issued)).toBe(true);
		expect(await verify(url, "read", ["a", "b/c", "d"])).toBe(false);
		expect(await verify(url, "read", ["a%2Fb", "c", "d"])).toBe(false);
	});
});

it("extracts a large uploaded PDF but skips storage reads above the extraction budget", async () => {
	const size = 16 * 1024 * 1024;
	const get = vi.fn(async () => ({
		size,
		blob: async () => new Blob([new Uint8Array(size)]),
	}));
	const env = { SKILL_ARTIFACTS: { get } as unknown as R2Bucket };
	const read = (
		size: number,
		filename = "handbook.pdf",
		mimeType = "application/pdf",
	) =>
		readWorkspaceFileContent(
			env,
			"handbook",
			{ filename, mimeType, size },
			async (blob) => {
				expect(blob.size).toBe(size);
				expect(blob.type).toBe("application/pdf");
				return "### Page 10\nLast page";
			},
		);
	expect((await read(size)).text).toEqual({
		status: "text",
		text: "## Page 10\n\nLast page",
	});
	expect((await read(size + 1)).text?.status).toBe("too_large");
	expect(
		(await read(10 * 1024 * 1024 + 1, "table.csv", "text/csv")).text,
	).toBeNull();
	expect(get).toHaveBeenCalledTimes(1);
});

it.each([
	["### Page 1\n\n### Page 2\n\n### Page 3\n", { pdfPageCount: 3 }],
	["### Page 1\n\n### Page 3\n", {}],
	["\n", {}],
])(
	"retains the page range only when a scan has consecutive page headings (%j)",
	async (body, pages) => {
		const env = {
			SKILL_ARTIFACTS: {
				get: async () => ({ size: 1, blob: async () => new Blob(["x"]) }),
			} as unknown as R2Bucket,
		};
		const { text } = await readWorkspaceFileContent(
			env,
			"scan",
			{ filename: "scan.pdf", mimeType: "application/pdf", size: 1 },
			async () => `# scan.pdf\n## Metadata\n- Title=Scan\n## Contents\n${body}`,
		);
		expect(text).toEqual({ status: "no_text", text: "", ...pages });
	},
);

it("keeps blank and partially readable pages alongside usable offer text", async () => {
	const env = {
		SKILL_ARTIFACTS: {
			get: async () => ({ size: 1, blob: async () => new Blob(["x"]) }),
		} as unknown as R2Bucket,
	};
	const { text } = await readWorkspaceFileContent(
		env,
		"offer",
		{ filename: "offer.pdf", mimeType: "application/pdf", size: 1 },
		async () =>
			"### Page 1\nPrice: EUR 120\n### Page 2\n\uFFFD\n### Page 3\nDiscount: 1\uFFFD%",
	);
	expect(text).toEqual({
		status: "text",
		text: [
			"## Page 1",
			"Price: EUR 120",
			"## Page 2",
			"(This page has no readable text.)",
			"## Page 3",
			"(Some characters in this text could not be read.)",
			"Discount: 1\uFFFD%",
		].join("\n\n"),
	});
});

it("aborts a hanging PDF conversion at 20 seconds and returns failed", async () => {
	vi.useFakeTimers();
	const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
		const controller = new AbortController();
		setTimeout(() => controller.abort(), ms);
		return controller.signal;
	});
	try {
		const env = {
			SKILL_ARTIFACTS: {
				get: async () => ({
					size: 1,
					blob: async () => new Blob(["x"]),
				}),
			} as unknown as R2Bucket,
		};
		const started = Promise.withResolvers<AbortSignal | undefined>();
		const read = readWorkspaceFileContent(
			env,
			"scan",
			{ filename: "scan.pdf", mimeType: "application/pdf", size: 1 },
			(_blob, _name, signal) => {
				started.resolve(signal);
				return new Promise(() => {});
			},
		);
		const signal = await started.promise;
		await vi.advanceTimersByTimeAsync(19_999);
		expect(signal?.aborted).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(signal?.aborted).toBe(true);
		await expect(read).resolves.toEqual({
			blocks: [],
			text: { status: "failed", text: "" },
		});
	} finally {
		timeout.mockRestore();
		vi.useRealTimers();
	}
});
