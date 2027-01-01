import { renderToStaticMarkup } from "react-dom/server";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { connectionCheckGuidance } from "@tedix/api-contract/utils/connection-capabilities";
import { describe, expect, it, vi } from "vite-plus/test";
import { sheetSourceHref } from "@/lib/sheet-source-link";
import { ChatMarkdown } from "./chat-markdown";
import { ChatOutputLinkContext } from "./chat-markdown-links";

/**
 * These assert on RENDERED OUTPUT, never on the sanitizer's return value.
 *
 * The bug they exist for was invisible to a string-level test by construction:
 * `sanitizeUntrustedMarkdown` returned a clean string for every input below,
 * and the markdown parser then DECODED the character reference the sanitizer
 * had no way to see, putting a live control back into the DOM. Only the render
 * knows what the operator actually reads, so only the render can prove it.
 */

/** RIGHT-TO-LEFT OVERRIDE — reorders everything after it on screen. */
const RLO = "\u202E";
/** RIGHT-TO-LEFT / LEFT-TO-RIGHT ISOLATE and POP DIRECTIONAL ISOLATE. */
const RLI = "\u2067";
const PDI = "\u2069";
/** LEFT-TO-RIGHT MARK / RIGHT-TO-LEFT MARK — implicit, and just as reordering. */
const LRM = "\u200E";
const RLM = "\u200F";

/** Every control the module claims to remove, live rather than encoded. */
const LITERAL_CONTROLS = [
	"\u061C",
	LRM,
	RLM,
	"\u202A",
	"\u202B",
	"\u202C",
	"\u202D",
	RLO,
	"\u2066",
	RLI,
	"\u2068",
	PDI,
];

function render(content: string): string {
	return renderToStaticMarkup(<ChatMarkdown content={content} />);
}

describe("ChatMarkdown details", () => {
	it("keeps a details block closed and leaves the words and links before it open", () => {
		const html = render(
			"Paging works now. [Open Work Item](/work/items/w1)\n\n```details\n- Commit: abc123\n```",
		);
		expect(html).toContain('href="/work/items/w1"');
		expect(html).toContain("Details");
		expect(html).toContain('aria-expanded="false"');
		expect(html).not.toContain("abc123");
	});
});

describe("ChatMarkdown line breaks", () => {
	it("shows a chat reply's five lines as lines, and leaves code alone", () => {
		const html = renderToStaticMarkup(
			<ChatMarkdown
				content={"a.md: **one**\nb.md: two\n\n```\nx\ny\n```"}
				preserveLineBreaks
			/>,
		);
		expect(html).toMatch(/one<\/strong><br\/?>\s*b\.md: two/);
		expect(html.match(/<br/g)).toHaveLength(1);
	});
});

describe("ChatMarkdown links", () => {
	it.each([
		[
			"restricted",
			"user",
			"00000000-0000-4000-8000-000000000001",
			"provider refused",
			"/account",
		],
		["unknown", "tenant", undefined, "Status unavailable", "/admin"],
	] as const)(
		"renders the %s status note as a check link to the exact account",
		(accountState, scope, connectionInstanceId, reason, path) => {
			const { statusNote } = connectionCheckGuidance({
				provider: { appId: "mail" },
				accountState,
				scope,
				connectionInstanceId,
			});
			const html = render(statusNote!);
			expect(html).toContain(reason);
			expect(html).toContain(
				`href="${path}/connections?check=mail${connectionInstanceId ? `&amp;connectionInstanceId=${connectionInstanceId}` : ""}"`,
			);
			expect(html).toContain(">Check now</a>");
		},
	);
	it("opens https links in a new tab with rel=noopener", () => {
		const html = render("[docs](https://docs.tedix.dev/x)");
		expect(html).toContain('href="https://docs.tedix.dev/x"');
		expect(html).toContain('rel="noopener noreferrer"');
		expect(html).toContain('target="_blank"');
	});

	it("keeps a saved passage link out of the current-file workspace pane", async () => {
		const outputId = "00000000-0000-4000-8000-000000000001";
		const source = sheetSourceHref({
			outputId,
			revision: 1,
			locator: { kind: "text", firstLine: 3, lastLine: 3 },
		});
		const openOutput = vi.fn();
		const host = document.createElement("div");
		const root = createRoot(host);
		try {
			await act(async () => {
				root.render(
					<ChatOutputLinkContext.Provider value={{ openOutput }}>
						<ChatMarkdown
							content={`[Line 3](${source}) and [Current file](/outputs/${outputId})`}
						/>
					</ChatOutputLinkContext.Provider>,
				);
			});
			const [passage, current] = host.querySelectorAll("a");
			expect(passage?.getAttribute("href")).toBe(source);
			expect(
				passage?.dispatchEvent(
					new MouseEvent("click", { bubbles: true, cancelable: true }),
				),
			).toBe(true);
			expect(openOutput).not.toHaveBeenCalled();
			current?.click();
			expect(openOutput).toHaveBeenCalledWith(outputId);
		} finally {
			await act(async () => root.unmount());
		}
	});

	it("retains a raw link destination without fetching remote icons or printing its query", () => {
		const address = "https://github.com/org/project?filter=recent";
		const html = render(address);
		expect(html).toContain('href="' + address + '"');
		expect(html).toContain("github.com/org/project…");
		expect(html).not.toContain("<img");
		expect(render("[release](https://github.com.example.net)")).not.toContain(
			"<svg",
		);
	});

	it("leaves http, javascript, and protocol-relative destinations as text", () => {
		for (const bad of ["http://x.com", "javascript:alert(1)", "//evil.com/x"]) {
			const html = render(`[click](${bad})`);
			expect(html, bad).not.toContain("<a");
			expect(html, bad).toContain("click");
		}
	});
});

describe("ChatMarkdown tables", () => {
	it("shows factory failures without the safety fences copied into cells", () => {
		const html = render(
			[
				"| Date | Status | Error | Step |",
				"| --- | --- | --- | --- |",
				"| Today | Failed | <<<external_factory_run_error>>> Capture is incomplete: 32191 of 32491 <<<end_external_factory_run_error>>> | `<<<external_factory_run_step>>> capture <<<end_external_factory_run_step>>>` |",
				"| Yesterday | Failed | <<<external_factory_run_error>>> Upstream timed out | |",
			].join("\n"),
		);

		expect(html).toContain("<table");
		expect(html).toContain('data-mobile-layout="stacked"');
		expect(html).toContain(">Error</span>");
		expect(html).toContain(
			">Capture is incomplete: 32191 of 32491</span></td>",
		);
		expect(html).toContain(">Upstream timed out</span></td>");
		expect(html).toContain(">capture</code>");
		expect(html).not.toContain("external_factory_run_");
	});
});

describe("ChatMarkdown direction controls", () => {
	it("removes a LITERAL override from the rendered document", () => {
		const html = render(`report${RLO}txt.exe`);
		expect(html).not.toContain(RLO);
		expect(html).toContain("reporttxt.exe");
	});

	it("removes every ENCODED control, not only the override", () => {
		const encoded = [
			// Embeddings/overrides U+202A–U+202E, hex then decimal.
			["&#x202A;", "&#x202B;", "&#x202C;", "&#x202D;", "&#x202E;"],
			["&#8234;", "&#8235;", "&#8236;", "&#8237;", "&#8238;"],
			// Isolates U+2066–U+2069, hex then decimal.
			["&#x2066;", "&#x2067;", "&#x2068;", "&#x2069;"],
			["&#8294;", "&#8295;", "&#8296;", "&#8297;"],
			// Implicit marks: LRM, RLM, ALM.
			["&#x200E;", "&#x200F;", "&#x061C;"],
			["&#8206;", "&#8207;", "&#1564;"],
		].flat();
		for (const spelling of encoded) {
			const html = render(`a${spelling}b`);
			for (const control of LITERAL_CONTROLS) {
				expect(html, spelling).not.toContain(control);
			}
			expect(html, spelling).toContain("ab");
		}
	});

	it("keeps raw HTML inert and literal, encoded or not", () => {
		// `skipHtml` plus the pre-parse angle-bracket escaping; entity spellings
		// decode to TEXT nodes, which React escapes on the way out.
		const html = render("<img onerror=x> and &#60;img onerror=y&#62;");
		expect(html).not.toContain("<img");
		expect(html).toContain("&lt;img onerror=x&gt;");
		expect(html).toContain("&lt;img onerror=y&gt;");
	});
});

describe("ChatMarkdown formulas and diagrams", () => {
	it("keeps prices and brackets in a sentence as text", () => {
		const html = render(
			"It costs $5 or $10 \\(see the list\\), and `\\(x^2\\)` is code.",
		);
		expect(html).toContain("It costs $5 or $10 (see the list), and");
		expect(html).toContain("\\(x^2\\)");
	});

	it("reads both ways models write a formula", () => {
		for (const source of [
			"$$\na < b\n$$",
			"\\[\na < b\n\\]",
			"```math\na < b\n```",
		]) {
			const html = render(source);
			expect(html).toContain("chat-markdown-formula");
			expect(html).toContain("a &lt; b");
			expect(html).not.toContain("$$");
		}
		expect(render("So \\(a < b\\) holds.")).toContain("a &lt; b");
		// Chats keep single new lines, which once broke on a formula in a sentence.
		expect(
			renderToStaticMarkup(
				<ChatMarkdown content={"So $$a < b$$\nholds."} preserveLineBreaks />,
			),
		).toContain("a &lt; b");
	});

	it("draws a diagram only once its block is finished", () => {
		const open = "```mermaid\nflowchart LR\n  A --> B";
		expect(render(open)).not.toContain("chat-markdown-diagram");
		expect(render(`${open}\n\`\`\``)).toContain("chat-markdown-diagram");
	});
});
