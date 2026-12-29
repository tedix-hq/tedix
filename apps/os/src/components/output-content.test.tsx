import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vite-plus/test";
import { OutputContentView } from "./output-content";

it("renders persisted rich marks without injecting raw HTML", () => {
	const html = renderToStaticMarkup(
		<OutputContentView
			content={{
				kind: "document",
				blocks: [{ type: "paragraph", text: "Safe" }],
				richText: {
					type: "doc",
					content: [
						{
							type: "paragraph",
							content: [
								{ type: "text", text: "Bold", marks: [{ type: "bold" }] },
								{ type: "text", text: " <script>alert(1)</script>" },
							],
						},
					],
				},
			}}
		/>,
	);
	expect(html).toContain("<strong>Bold</strong>");
	expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
	expect(html).not.toContain("<script>");
});

it("uses current titles or deliberate names below the shared thumbnails", () => {
	const content = canonicalizeOutputContent({
		kind: "presentation",
		slides: [
			{ title: "Winter plan", bullets: [] },
			{ title: "Spring plan", bullets: [] },
		],
	});
	if (content.kind !== "presentation") throw new Error("Expected presentation");
	const [winter, spring] = content.deck.slides;
	Object.assign(winter!, { name: "Untitled slide", nameMode: undefined });
	Object.assign(spring!, { name: "Untitled slide copy", nameMode: undefined });
	const render = () =>
		renderToStaticMarkup(<OutputContentView content={content} />);
	const html = render();
	expect(html).toContain('aria-label="Slide 1: Winter plan"');
	expect(html).toContain('aria-label="Slide 2: Spring plan"');
	expect(html).toContain(">01</span>Winter plan</span>");
	expect(html).toContain(">02</span>Spring plan</span>");

	Object.assign(spring!, { name: "Team roadmap", nameMode: "custom" });
	const custom = render();
	expect(custom).toContain('aria-label="Slide 2: Team roadmap"');
	expect(custom).toContain(">02</span>Team roadmap</span>");
});

it("shows zero slides and disables navigation in an empty presentation", () => {
	const html = renderToStaticMarkup(
		<OutputContentView
			content={{
				kind: "presentation",
				slides: [],
				deck: {
					width: 1200,
					height: 675,
					activeSlideId: "missing",
					slides: [],
				},
			}}
			onEdit={() => {}}
		/>,
	);

	expect(html).toContain("This presentation has no slides yet.");
	expect(html).toMatch(
		/role="status"[^>]*>.*?<\/span>0<span[^>]*> \/ <\/span>.*?<\/span>0<\/span>/,
	);

	const buttons = html.match(/<button\b[^>]*>/g) ?? [];
	for (const [label, key] of [
		["Previous slide", "ArrowLeft"],
		["Next slide", "ArrowRight"],
		["Present", "F"],
	]) {
		const button = buttons.find((tag) => tag.includes(`aria-label="${label}"`));
		expect(button).toContain(`aria-keyshortcuts="${key}"`);
		expect(button).toContain(' disabled=""');
	}
	const edit = buttons.find((tag) => tag.includes('aria-label="Edit slides"'));
	expect(edit).toContain('aria-keyshortcuts="E"');
});
