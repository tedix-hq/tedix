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
