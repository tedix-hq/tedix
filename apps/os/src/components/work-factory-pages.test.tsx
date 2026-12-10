import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vite-plus/test";
import { EvidenceReference } from "./work-factory-pages";

it.each([
	"javascript:alert(1)",
	"data:text/html,unsafe",
	"file:///etc/passwd",
	"artifact://receipt/1",
])("renders evidence %s as inert text", (uri) => {
	const html = renderToStaticMarkup(
		<EvidenceReference uri={uri} label="Evidence" />,
	);
	expect(html).not.toContain("href=");
	expect(html).toContain(uri.replaceAll("&", "&amp;"));
});
