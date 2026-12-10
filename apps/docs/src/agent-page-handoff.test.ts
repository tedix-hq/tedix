import { expect, it } from "vite-plus/test";
import { currentPageMarkdownUrl } from "../template/agent-page-handoff";

it("keeps a private preview handoff in the preview and drops its signed access parameters", () => {
	expect(
		currentPageMarkdownUrl(
			"https://docs-admin.example.invalid/preview/build-1/guide/index.html?org=acme&expires=123&signature=secret#step",
		),
	).toBe("https://docs-admin.example.invalid/preview/build-1/guide/index.md");
});
