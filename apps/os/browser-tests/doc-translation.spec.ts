import assert from "node:assert/strict";
import { join } from "node:path";
import type { OsRichTextNode } from "@tedix/api-contract/schemas/os-output-document";
import { startEditorTabs } from "./doc-editor-tabs";

const text = (value: string): OsRichTextNode => ({ type: "text", text: value });
const paragraph = (value: string): OsRichTextNode => ({
	type: "paragraph",
	content: [text(value)],
});
const image = (alt: string, png: string): OsRichTextNode => ({
	type: "image",
	attrs: { src: `data:image/png;base64,${png}`, alt },
});
const floorPlan =
	"iVBORw0KGgoAAAANSUhEUgAAAKgAAAA0CAIAAACRjeTbAAAApUlEQVR42u3bsQmAMBRF0eziWE7h1LY29tlBkPieB24fyCk+CfxxXrd+2HAF4AVe4AVe4AVe4AVe6fDbfigx8ODBg38Av2QUrT09MfDgwYMHDx48ePDgwYNvgI9+aoMHDx48+Nz5asaDBw8ePHjw4MGDBw8ePPhS+Mp/cvDgwYMHDx48ePDgwYMHD/59eNmdE3i1wqsy8OAFXuAFXuAFXuAFXh9vAlTLAiSnTYdcAAAAAElFTkSuQmCC";
const sketch =
	"iVBORw0KGgoAAAANSUhEUgAAAKgAAAA0CAIAAACRjeTbAAAAo0lEQVR42u3auwkAIRRFQRuyJVuwbNNNzK3BzyrowMkvvAE32VC+qgcLTgBe4AVe4AVeS4s5DQcePHjw4MGDBw8evKODF3iBJ7FBAjx48ODBgwcP/jH4uyXAgwcPHjx48ODBgwcPHjz4n+FJgCcBngR4EuBJgCcB3hx4c+DNgTcH3hx4c+DNgTfn92qBF3h1ws98fnQw8OA99QIP3hXAC7zurgG1okq+m9BRUgAAAABJRU5ErkJggg==";
const cell = (type: string, value: string): OsRichTextNode => ({
	type,
	content: [paragraph(value)],
});

const german = [
	"Angebot für Kranich Studio",
	"Mira Fink bestätigt den Termin am 12. März 2027.",
	"Leistung",
	"Preis",
	"Entwurf",
	"1.250,00 €",
	"Nächste Schritte",
	"Bitte senden Sie Ihre Rückmeldung.",
];
const english = [
	"Quote for Kranich Studio",
	"Mira Fink confirms the date on 12. März 2027.",
	"Service",
	"Price",
	"Design",
	"1.250,00 €",
	"Next steps",
	"Please send your feedback.",
];
const headings = (value: string) => ({
	type: "heading",
	attrs: { level: 2 },
	content: [{ ...text(value), marks: [{ type: "bold" }] }],
});
const layout = (values: string[]) => [
	headings(values[0]!),
	paragraph(values[1]!),
	{
		type: "table",
		content: [
			{
				type: "tableRow",
				content: values.slice(2, 4).map((value) => cell("tableHeader", value)),
			},
			{
				type: "tableRow",
				content: values.slice(4, 6).map((value) => cell("tableCell", value)),
			},
		],
	},
	image("Figure 1 — Floor plan", floorPlan),
	{ type: "pageBreak" },
	headings(values[6]!),
	paragraph(values[7]!),
	image("Figure 2 — Sketch", sketch),
];

for (const width of [1280, 375]) {
	const phone = width === 375;
	const tabs = await startEditorTabs({
		kind: "document",
		phone: phone ? { width, height: 844 } : undefined,
		content: {
			kind: "document",
			blocks: [],
			richText: { type: "doc", content: layout(german) },
		},
	});
	try {
		const before = await tabs.saved();
		const draft = [...english];
		draft[1] = "Maria Fink confirms the date on 13. März 2027.";
		draft[5] = "1.520,00 €";
		const { page, frame } = await tabs.open((page) =>
			page.addInitScript(
				({ source, draft }) => {
					Object.assign(window, {
						modelCalls: 0,
						Translator: {
							create: async () => {
								(window as unknown as { modelCalls: number }).modelCalls++;
								return {
									translate: async (text: string) =>
										draft[source.indexOf(text)],
								};
							},
						},
					});
				},
				{ source: german, draft },
			),
		);
		const activate = (target: ReturnType<typeof frame.getByRole>) =>
			phone ? target.tap() : target.click();
		await activate(frame.getByRole("button", { name: "More", exact: true }));
		await activate(
			frame.getByRole("menuitem", { name: "Translate to another language" }),
		);
		const review = frame.getByRole("dialog", {
			name: "Translate to another language",
		});
		const names = review.getByRole("textbox", { name: /Names to keep/ });
		await names.fill("Kranich Studio\nMira Fink");
		const modelCalls = () =>
			page.evaluate(
				() => (window as unknown as { modelCalls: number }).modelCalls,
			);
		assert.equal(
			await modelCalls(),
			0,
			"opening the review must not use a model",
		);
		const input = (index: number) =>
			review.getByRole("textbox", {
				name: `English text ${index + 1}`,
				exact: true,
			});
		if (phone) {
			for (const [index, value] of draft.entries())
				await input(index).fill(value);
		} else {
			await activate(
				review.getByRole("button", { name: "Draft with on-device model" }),
			);
		}
		const nameWarning = review.getByText(/Name changed: Mira Fink/);
		await nameWarning.waitFor();
		await review.getByText(/1\.250,00 € → 1\.520,00 €/).waitFor();
		assert.match(
			await nameWarning.innerText(),
			/12\. März 2027 → 13\. März 2027/,
		);
		assert.equal(await modelCalls(), phone ? 0 : 1);
		const save = review.getByRole("button", { name: "Save English copy" });
		assert.equal(await save.isDisabled(), true);
		const evidence = process.env.TEDIX_DOC_TRANSLATION_PROOF;
		if (evidence) {
			await nameWarning.scrollIntoViewIfNeeded();
			await page.screenshot({
				path: join(evidence, `translation-review-${width}.png`),
			});
		}
		await input(1).fill(english[1]!);
		await input(5).fill(english[5]!);
		assert.equal(
			await save.isDisabled(),
			true,
			"review is required even when values match",
		);
		await activate(review.getByRole("checkbox"));
		const receipt = page.waitForResponse((response) =>
			response.url().endsWith("/api/rpc/osWorkspaces/outputs/duplicate"),
		);
		await activate(save);
		const response = await receipt;
		assert.ok(response.ok(), await response.text());
		const { output } = (await response.json()).json;
		assert.notEqual(output.id, tabs.outputId);
		await review
			.getByText("English copy saved. The German original is unchanged.")
			.waitFor();
		assert.deepEqual(await tabs.saved(), before);
		const copy = await tabs.saved(output.id);
		assert.equal(copy.revision, 1);
		assert.deepEqual(copy.content.richText.content, layout(english));
		const copyButton = review.getByRole("button", {
			name: "Open English copy",
		});
		await activate(copyButton);
		const displayedCopy = page
			.frameLocator('iframe[title]:not([title=""])')
			.first()
			.frameLocator("iframe");
		await displayedCopy
			.getByRole("heading", { name: english[0] })
			.waitFor({ timeout: 60_000 });
		assert.equal(await displayedCopy.locator(".tiptap table").count(), 1);
		assert.equal(
			await displayedCopy.locator(".tiptap [data-doc-page-break]").count(),
			1,
		);
		assert.equal(await displayedCopy.locator(".tiptap img").count(), 2);
		if (evidence)
			await page.screenshot({
				path: join(evidence, `translation-copy-${width}.png`),
			});
		console.log(
			`German-to-English copy verified at ${width}px (${phone ? "manual offline" : "opt-in model stand-in"}).`,
		);
	} finally {
		await tabs.stop();
	}
}
