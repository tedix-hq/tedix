// Requires macOS, swiftc, Poppler, Docker, and the Playwright Chromium install.
// Run from the repository root: bun apps/os/browser-tests/local-scan-search.spec.ts
import { getApiClient } from "@tedix/api-client/client";
import type { ApiContract } from "@tedix/api-contract/contracts/api";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { startLocalCorePostgres } from "../../../scripts/lib/local-core-postgres";
import { fixturePort } from "./fixture-server";

assert.equal(
	process.platform,
	"darwin",
	"The proof uses Apple's offline Vision OCR",
);
const root = new URL("../../../", import.meta.url).pathname;
const scratch = await mkdtemp(join(tmpdir(), "scan-"));
try {
	const reader = join(scratch, "ocr");
	const compiler = Bun.spawnSync([
		"swiftc",
		join(import.meta.dirname, "scan-reader.swift"),
		"-o",
		reader,
	]);
	assert.equal(compiler.exitCode, 0, compiler.stderr.toString());
	const generated = Bun.spawnSync([reader, "--make-fixture"]);
	assert.equal(generated.exitCode, 0, generated.stderr.toString());
	const pdf = generated.stdout;
	const embedded = Bun.spawnSync(["pdftotext", "-", "-"], { stdin: pdf });
	assert.equal(embedded.exitCode, 0, embedded.stderr.toString());
	assert.equal(
		embedded.stdout.toString().trim(),
		"",
		"The PDF has no embedded text",
	);
	assert(!pdf.includes("Sambucus"), "The clue must only be in the pixels");
	const fixture = join(scratch, "field-notes.pdf");
	await Bun.write(fixture, pdf);
	const recognized = Bun.spawnSync([reader, fixture], { timeout: 10_000 });
	assert.equal(recognized.exitCode, 0, recognized.stderr.toString());

	let reads = 0;
	const scanReader = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		maxRequestBodySize: pdf.length,
		async fetch(request) {
			if (request.method !== "POST" || new URL(request.url).pathname !== "/")
				return new Response(null, { status: 404 });
			const bytes = Buffer.from(await request.arrayBuffer());
			if (!bytes.equals(pdf)) return new Response(null, { status: 400 });
			reads++;
			return new Response(recognized.stdout, {
				headers: { "Content-Type": "application/json" },
			});
		},
	});
	try {
		const osPort = fixturePort();
		const origin = `http://localhost:${osPort}`;
		const database = await startLocalCorePostgres(scratch);
		const server = Bun.spawn(["bun", "run-local", "--demo", "--no-install"], {
			cwd: root,
			env: {
				...process.env,
				TEDIX_LOCAL_CORE_DATABASE_URL: database.url,
				TEDIX_LOCAL_PERSIST_TO: scratch,
				TEDIX_LOCAL_API_PORT: fixturePort(),
				TEDIX_LOCAL_OS_PORT: osPort,
				TEDIX_LOCAL_MCP_PORT: fixturePort(),
				TEDIX_LOCAL_MCP_UI_PORT: fixturePort(),
				TEDIX_LOCAL_SCAN_READER_PORT: String(scanReader.port),
			},
			stdout: "pipe",
			stderr: "inherit",
		});
		const ready = Promise.withResolvers<void>();
		const logs = (async () => {
			let trailing = "";
			for await (const text of server.stdout.pipeThrough(
				new TextDecoderStream(),
			)) {
				process.stdout.write(text);
				const lines = (trailing + text).split("\n");
				trailing = lines.pop() ?? "";
				if (lines.includes(`✓ Tedix OS: ${origin}`)) ready.resolve();
			}
			throw new Error("Local Tedix stopped");
		})();
		try {
			const timeout = AbortSignal.timeout(360_000);
			await Promise.race([
				ready.promise,
				logs,
				new Promise<never>((_, reject) =>
					timeout.addEventListener("abort", () => reject(timeout.reason), {
						once: true,
					}),
				),
			]);
			const api = getApiClient<ApiContract>(`${origin}/api`);
			const { workspaces, resources, outputs } = api.osWorkspaces;
			const workspace = (await workspaces.list({})).items.find(
				(item) => item.name === "Reddit opportunities",
			);
			assert(workspace, "The fictional workspace must exist");
			const workspaceId = workspace.id;
			const filename = "Hillside field notes.pdf";
			assert.equal(
				(await outputs.library({ search: "Sambucus" })).items.length,
				0,
			);
			const { parts, resourceId } = await resources.requestFileUpload({
				workspaceId,
				filename,
				mimeType: "application/pdf",
				size: pdf.length,
			});
			assert.equal(parts.length, 1);
			const part = new URL(parts[0]!.url);
			const upload = await fetch(
				`${origin}/api${part.pathname}${part.search}`,
				{
					method: "PUT",
					body: pdf,
					redirect: "error",
				},
			);
			assert(upload.ok, await upload.clone().text());
			const { outputId } = await resources.confirmFileUpload({
				workspaceId,
				resourceId,
				document: true,
				parts: [await upload.json()],
			});
			assert(outputId, "The upload must be published into Files");
			const deadline = Date.now() + 25_000;
			let indexed;
			do {
				indexed = (await outputs.library({ search: "Sambucus" })).items.find(
					(item) => item.output.id === outputId,
				);
				if (indexed) break;
				await Bun.sleep(300);
			} while (Date.now() < deadline);
			assert.equal(
				reads,
				1,
				"The workspace index must call the scan reader once",
			);
			assert.equal(indexed?.pdfMatch?.page, 2);
			assert.match(indexed.pdfMatch.snippet, /The hillside sample is Sambucus/);

			const browser = await chromium.launch();
			try {
				for (const width of [1280, 375]) {
					const page = await browser.newPage({
						viewport: { width, height: 850 },
						hasTouch: width === 375,
						reducedMotion: "reduce",
					});
					await page.goto(`${origin}/outputs`);
					await page
						.getByRole("button", { name: "Search", exact: true })
						.filter({ visible: true })
						.first()
						.click();
					const dialog = page.getByRole("dialog", { name: "Quick search" });
					await dialog
						.getByRole("combobox", { name: "Search OS pages and resources" })
						.fill("Sambucus");
					const match = dialog
						.getByRole("option")
						.filter({ hasText: filename });
					try {
						await match
							.getByText(/Page 2 · The hillside sample is Sambucus/)
							.waitFor();
					} catch (error) {
						console.error(
							`Scan reader calls: ${reads}\n${await dialog.innerText()}`,
						);
						throw error;
					}
					if (process.env.SEARCH_PROOF_DIR)
						await page.screenshot({
							path: join(
								process.env.SEARCH_PROOF_DIR,
								`scan-search-${width}.png`,
							),
						});
					await match.click();
					await page.waitForURL((url) => url.searchParams.get("page") === "2");
					await page.close();
					console.log(
						`PASS at ${width}px: image-only scan matched Sambucus in the page 2 excerpt and opened page 2`,
					);
				}
			} finally {
				await browser.close();
			}
		} catch (error) {
			const log = Bun.file(join(scratch, "server.log"));
			if (await log.exists())
				console.error(
					(await log.text())
						.split("\n")
						.flatMap((line, index, lines) =>
							/confirmFileUpload.*Failed|Workspace file text|workspace_file_search/.test(
								line,
							)
								? lines.slice(index, index + 12)
								: [],
						)
						.slice(-48)
						.join("\n"),
				);
			throw error;
		} finally {
			server.kill("SIGTERM");
			await server.exited;
			await logs.catch(() => {});
			database.stop({ remove: true });
		}
	} finally {
		await scanReader.stop(true);
	}
} finally {
	await rm(scratch, { recursive: true, force: true });
}
