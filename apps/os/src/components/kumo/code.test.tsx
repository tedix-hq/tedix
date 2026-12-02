import type { ShikiProviderProps } from "@cloudflare/kumo/code";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { shikiProviderCalls } = vi.hoisted(() => ({
	shikiProviderCalls: vi.fn<(props: ShikiProviderProps) => void>(),
}));

vi.mock("@cloudflare/kumo/code", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@cloudflare/kumo/code")>();
	return {
		...actual,
		ShikiProvider(props: ShikiProviderProps) {
			shikiProviderCalls(props);
			return actual.ShikiProvider(props);
		},
	};
});

import {
	CodeBlock,
	CodeBlockContent,
	CodeInline,
	CodeSyntaxProvider,
} from "./code";

describe("Kumo Code adapters", () => {
	beforeEach(() => {
		shikiProviderCalls.mockClear();
	});

	it("renders inline code as a semantic <code> element", () => {
		const html = renderToStaticMarkup(<CodeInline>run_skill</CodeInline>);

		expect(html).toMatch(/^<code/);
		expect(html).toContain('data-slot="code-inline"');
		expect(html).toContain("run_skill");
	});

	it("shares one ShikiProvider across multiple CodeBlocks and nested default providers", () => {
		const html = renderToStaticMarkup(
			<CodeSyntaxProvider>
				<CodeBlock code="bun run test" lang="bash" />
				<CodeBlock code="const x = 1;" lang="typescript" />
				<CodeSyntaxProvider>
					<CodeBlock code='{"ok": true}' lang="json" />
				</CodeSyntaxProvider>
				<CodeBlockContent code="a: 1" lang="yaml" />
			</CodeSyntaxProvider>,
		);

		expect(shikiProviderCalls).toHaveBeenCalledTimes(1);
		expect(html.match(/<pre/g)).toHaveLength(4);
		expect(html).toContain("bun run test");
		expect(html).toContain("const x = 1;");
		expect(html).toContain("a: 1");
	});

	it("mounts a scoped ShikiProvider when a nested provider requests extra languages", () => {
		renderToStaticMarkup(
			<CodeSyntaxProvider>
				<CodeBlock code="bun run test" lang="bash" />
				<CodeSyntaxProvider languages={["python"]}>
					<CodeBlock code="print(1)" lang="python" />
				</CodeSyntaxProvider>
			</CodeSyntaxProvider>,
		);

		expect(shikiProviderCalls).toHaveBeenCalledTimes(2);
		expect(shikiProviderCalls.mock.calls[1]?.[0].languages).toContain("python");
	});

	it("falls back to its own ShikiProvider when CodeBlock renders standalone", () => {
		const html = renderToStaticMarkup(
			<CodeBlock code="bun run test" lang="bash" />,
		);

		expect(shikiProviderCalls).toHaveBeenCalledTimes(1);
		expect(html.match(/<pre/g)).toHaveLength(1);
		expect(html).toContain("bun run test");
	});
});
