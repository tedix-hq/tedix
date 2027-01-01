import assert from "node:assert/strict";
import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { chromium, type Page } from "playwright";
import { startFixtureServer } from "./fixture-server";

const mime =
	"application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const terms = [
	["Start date", "1 March 2027", "15 March 2027"],
	["Delivery window", "10 business days", "12 business days"],
	["Support hours", "09:00–17:00", "09:00–18:00"],
	["Notices", "contracts@cedar.example", "agreements@cedar.example"],
	["Payment", "30 days", "7 days"],
	["Cancellation notice", "60 days", "15 days"],
	["Invoicing", "Monthly", "Twice monthly"],
	["Setup fee", "€1,250", "€1,850"],
] as const;

function agreement(copy: 1 | 2) {
	return [
		{ type: "heading" as const, level: 1, text: "Cedar service agreement" },
		...terms.slice(0, 6).map(([term, ...values]) => ({
			type: "paragraph" as const,
			text: `${term}: ${values[copy - 1]}.`,
		})),
		{
			type: "table" as const,
			headers: ["Schedule A", "Term"],
			rows: terms
				.slice(6)
				.map(([term, before, after]) => [term, copy === 1 ? before : after]),
		},
	];
}

async function word(copy: 1 | 2) {
	const paragraph = (text: string) =>
		`<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
	const body = agreement(copy)
		.map((block) =>
			block.type === "table"
				? `<w:tbl>${[block.headers, ...block.rows].map((row) => `<w:tr>${row.map((cell) => `<w:tc>${paragraph(cell)}</w:tc>`).join("")}</w:tr>`).join("")}</w:tbl>`
				: paragraph(block.text),
		)
		.join("");
	const zip = new ZipWriter(new Uint8ArrayWriter());
	await zip.add(
		"[Content_Types].xml",
		new TextReader(
			`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
		),
	);
	await zip.add(
		"word/document.xml",
		new TextReader(
			`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
		),
	);
	return Buffer.from(await zip.close());
}

async function checkChanges(page: Page, width: number) {
	const results = page.getByRole("region", { name: "Document comparison" });
	await results.getByRole("heading", { name: "8 changes" }).waitFor();
	const entries = results.getByRole("listitem");
	assert.equal(await entries.count(), 8);
	for (const [index, [term]] of terms.entries()) {
		const entry = entries.nth(index);
		const text = (await entry.textContent())!;
		assert.match(text, new RegExp(`^${index + 1}\\.`));
		assert.equal((await entry.locator("del").count()) > 0, true, term);
		assert.equal((await entry.locator("ins").count()) > 0, true, term);
		if (index < 6) assert(text.includes(term), text);
		const bounds = await entry.boundingBox();
		assert(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width);
	}
	for (const [index, row] of [
		[6, 2],
		[7, 3],
	]) {
		const entry = entries.nth(index!);
		assert(
			(await entry.textContent())!.includes(`Table 1, row ${row}, column 2`),
		);
		assert.equal(await entry.locator("del").textContent(), terms[index!]![1]);
		assert.equal(await entry.locator("ins").textContent(), terms[index!]![2]);
	}
	const drawer = page.getByRole("dialog", { name: "Compare documents" });
	assert(
		await drawer
			.locator("[data-slot=dialog-body]")
			.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
	);
}

const server = await startFixtureServer("/outputs", { shared: false });
try {
	const browser = await chromium.launch();
	try {
		const files = await Promise.all([word(1), word(2)]);
		for (const width of [1440, 375]) {
			const page = await browser.newPage({
				viewport: { width, height: 850 },
				isMobile: width === 375,
				hasTouch: width === 375,
				reducedMotion: "reduce",
			});
			try {
				await page.route("**/*", (route) =>
					new URL(route.request().url()).origin === server.origin
						? route.continue()
						: route.abort(),
				);
				const rpc = async (method: string, json: Record<string, unknown>) => {
					const response = await page.request.post(
						`${server.origin}/api/rpc/osWorkspaces/${method}`,
						{ data: { json } },
					);
					assert(response.ok(), `${method}: ${await response.text()}`);
					return (await response.json()).json;
				};
				const name = `Cedar agreements ${width}`;
				const { workspace } = await rpc("workspaces/create", {
					name,
					visibility: "private",
				});
				const filenames = [
					`Cedar original ${width}.docx`,
					`Cedar returned ${width}.docx`,
				];
				const uploads: string[] = [];
				for (const [index, filename] of filenames.entries()) {
					const data = files[index]!;
					const upload = await rpc("resources/requestFileUpload", {
						workspaceId: workspace.id,
						filename,
						mimeType: mime,
						size: data.length,
					});
					const response = await page.request.put(upload.parts[0].url, {
						data,
					});
					assert(response.ok(), await response.text());
					const saved = await rpc("resources/confirmFileUpload", {
						workspaceId: workspace.id,
						resourceId: upload.resourceId,
						parts: [await response.json()],
						document: true,
					});
					uploads.push(saved.outputId);
				}
				const url = new URL(`/workspace/${workspace.id}`, server.origin);
				if (width === 375) url.searchParams.set("pane", "files");
				const openComparison = async (title: string) => {
					await page.goto(url.href);
					await page
						.getByRole("button", { name: `Actions for ${title}`, exact: true })
						.click();
					await page
						.getByRole("menuitem", { name: "Compare documents" })
						.click();
					return page.getByRole("dialog", { name: "Compare documents" });
				};
				const select = async (field: string, option: string | RegExp) => {
					const picker = page.getByRole("combobox", {
						name: field,
						exact: true,
					});
					await picker.click();
					await page.getByRole("option", { name: option }).click();
					const selected = await picker.textContent();
					assert(
						typeof option === "string"
							? selected?.includes(option)
							: option.test(selected ?? ""),
					);
				};
				const dialog = await openComparison(filenames[0]!);
				await select("Returned copy document", filenames[1]!);
				await select("Original version", /^Version 1 ·/);
				await select("Returned copy version", /^Version 1 ·/);
				const compare = dialog.getByRole("button", {
					name: "Compare selected versions",
				});
				await compare.click();
				await checkChanges(page, width);
				const evidence = process.env.TEDIX_COMPARISON_EVIDENCE_DIR;
				if (evidence) {
					await page.screenshot({
						path: `${evidence}/cedar-${width}.png`,
					});
					await dialog
						.getByText("8. Table 1, row 3, column 2", { exact: true })
						.scrollIntoViewIfNeeded();
					await page.screenshot({
						path: `${evidence}/cedar-${width}-table.png`,
					});
				}

				// Refuse one source at a time after it was already read successfully.
				for (const [index, source] of ["original", "returned copy"].entries()) {
					const path = `**/api/local-files/media/${workspace.id}/${uploads[index]}`;
					await page.route(path, (route) => route.fulfill({ status: 403 }));
					await compare.click();
					await dialog
						.getByText(
							`The ${source} is unavailable or you no longer have access.`,
						)
						.waitFor();
					assert.equal(
						await dialog
							.getByRole("region", { name: "Document comparison" })
							.count(),
						0,
					);
					await page.unroute(path);
				}
				for (const [index, outputId] of uploads.entries()) {
					const { revisions } = await rpc("outputs/history", { outputId });
					assert.deepEqual(
						revisions.map(({ id }: { id: string }) => id),
						[outputId],
					);
					const file = await rpc("resources/getFile", {
						workspaceId: workspace.id,
						resourceId: outputId,
					});
					const bytes = await (
						await page.request.get(`${server.origin}${file.url}`)
					).body();
					assert.deepEqual(bytes, files[index]);
				}

				const { output, revision } = await rpc("outputs/create", {
					workspaceId: workspace.id,
					kind: "document",
					title: "Cedar saved agreement",
					content: { kind: "document", blocks: agreement(1) },
				});
				const returned = await rpc("outputs/revise", {
					outputId: output.id,
					expectedRevisionId: revision.id,
					content: { kind: "document", blocks: agreement(2) },
				});
				await rpc("outputs/revise", {
					outputId: output.id,
					expectedRevisionId: returned.revision.id,
					content: {
						kind: "document",
						blocks: [{ type: "paragraph", text: "Later draft" }],
					},
				});
				await openComparison(output.title);
				await select("Original version", /^Version 1 ·/);
				await select("Returned copy version", /^Version 2 ·/);
				await compare.click();
				await checkChanges(page, width);
				const historyPath = "**/api/rpc/osWorkspaces/outputs/history";
				for (const [revisionId, source] of [
					[revision.id, "original"],
					[returned.revision.id, "returned copy"],
				]) {
					await page.route(historyPath, (route) =>
						route.request().postDataJSON()?.json?.revisionId === revisionId
							? route.fulfill({ status: 403 })
							: route.continue(),
					);
					await compare.click();
					await dialog
						.getByText(
							`The ${source} is unavailable or you no longer have access.`,
						)
						.waitFor();
					assert.equal(
						await dialog
							.getByRole("region", { name: "Document comparison" })
							.count(),
						0,
					);
					await page.unroute(historyPath);
				}
				assert.equal(
					(await rpc("outputs/history", { outputId: output.id })).revisions
						.length,
					3,
				);
				console.log(
					`Cedar agreement: eight ordered changes from two Word uploads and two pinned versions, at ${width}px`,
				);
			} finally {
				await page.close();
			}
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
