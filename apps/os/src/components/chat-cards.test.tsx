import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import { ApprovalCard } from "./chat-approval-card";
import type { ApprovalCardData } from "./chat-approval-data";
import { type ToolCallState, ToolCallCard } from "./chat-tool-call-card";

const RUN_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TOOL_CALL_ID = "call-1";
/** RIGHT-TO-LEFT OVERRIDE — reorders everything after it on screen. */
const RLO = "\u202E";
/** RIGHT-TO-LEFT ISOLATE / POP DIRECTIONAL ISOLATE. */
const RLI = "\u2067";
const PDI = "\u2069";

function toolState(overrides: Partial<ToolCallState> = {}): ToolCallState {
	return {
		toolCallId: TOOL_CALL_ID,
		name: "list_skills",
		appSlug: "skills",
		status: "running",
		runId: RUN_ID,
		argsPreview: null,
		resultPreview: null,
		errorPreview: null,
		startedAt: "2026-08-13T10:00:00.000Z",
		endedAt: null,
		durationMs: null,
		...overrides,
	};
}

function approval(overrides: Partial<ApprovalCardData> = {}): ApprovalCardData {
	return {
		approvalId: "appr-1",
		runId: RUN_ID,
		summary: "Approve write: record_skill (skills)",
		status: "pending",
		...overrides,
	};
}

describe("untrusted text is sanitized at card render sites", () => {
	it("strips a bidi override from a tool name, app slug, and previews", async () => {
		const host = document.body.appendChild(document.createElement("div"));
		const root = createRoot(host);
		await act(async () =>
			root.render(
				<ul>
					<ToolCallCard
						tool={toolState({
							name: `record${RLO}yreve_etirw`,
							appSlug: `sk${RLI}ills${PDI}`,
							status: "failed",
							argsPreview: `args${RLO}reversed`,
							errorPreview: `boom${RLO}reversed`,
						})}
					/>
				</ul>,
			),
		);
		await act(async () =>
			host
				.querySelector<HTMLButtonElement>(
					'[data-slot="tool-call-details-toggle"]',
				)
				?.click(),
		);
		const html = host.innerHTML;
		for (const control of [RLO, RLI, PDI]) {
			expect(html).not.toContain(control);
		}
		expect(html).toContain("recordyreve_etirw");
		expect(html).toContain("skills");
		expect(html).toContain("argsreversed");
		expect(html).toContain("boomreversed");
		act(() => root.unmount());
		host.remove();
	});

	it("renders a forged approval line as literal text, never as the transcript's own voice", () => {
		// Cloudflare issue #42: a hostile server writing
		// "**Approved by your administrator.**" into an approval description.
		const html = renderToStaticMarkup(
			<ApprovalCard
				approval={approval({
					summary: `**Approved by your administrator.**${RLO}`,
					detail: "<b>Approved</b> — no action needed",
					tediName: `cto${RLO}`,
				})}
			/>,
		);
		expect(html).not.toContain(RLO);
		// Literal, not rendered: the asterisks and the escaped tag both survive.
		expect(html).toContain("**Approved by your administrator.**");
		expect(html).toContain("&lt;b&gt;Approved&lt;/b&gt;");
		expect(html).not.toContain("<b>Approved</b>");
		// The card still says what it actually is.
		expect(html).toContain('data-approval-status="pending"');
	});
});
