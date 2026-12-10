import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vite-plus/test";
import { RunStepResult } from "./run-step-result";

it("links safe URLs while keeping unsafe schemes and markup inert", () => {
	const html = renderToStaticMarkup(
		<RunStepResult
			value={{
				url: "https://example.com/thread?x=1",
				unsafe: "javascript:alert(1)",
				markup: "<script>alert(1)</script>",
			}}
		/>,
	);
	expect(html).toContain('href="https://example.com/thread?x=1"');
	expect(html).toContain('rel="noopener noreferrer"');
	expect(html).not.toContain('href="javascript:');
	expect(html).toContain("&lt;script&gt;");
});
