import { describe, expect, it } from "vite-plus/test";
import { currentPageMarkdownUrl } from "../template/agent-page-handoff";

describe("page-local agent handoff", () => {
	it("keeps an organization-protected handoff on its current tenant host", () => {
		expect(
			currentPageMarkdownUrl("https://internal.example.invalid/runbook/"),
		).toBe("https://internal.example.invalid/runbook/index.md");
	});

	it("keeps a private preview handoff in the preview and drops access parameters", () => {
		const markdownUrl = currentPageMarkdownUrl(
			"https://docs-admin.example.invalid/preview/build-1/guide/?org=acme&expires=123&signature=secret#step",
		);

		expect(markdownUrl).toBe(
			"https://docs-admin.example.invalid/preview/build-1/guide/index.md",
		);
		expect(markdownUrl).not.toContain("docs.example.invalid/guide");
		expect(markdownUrl).not.toContain("org=acme");
		expect(markdownUrl).not.toContain("expires=123");
		expect(markdownUrl).not.toContain("secret");
	});

	it("normalizes a private preview index.html URL inside that preview", () => {
		expect(
			currentPageMarkdownUrl(
				"https://docs-admin.example.invalid/preview/build-1/guide/index.html?org=acme&signature=secret",
			),
		).toBe("https://docs-admin.example.invalid/preview/build-1/guide/index.md");
	});
});
