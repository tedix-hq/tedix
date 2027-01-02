import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import { type ToolSet, tool } from "ai";
import { z } from "zod";
import {
	type BrowserInteractionAction,
	type BrowserInteractionMode,
	browserInteractionProgram,
	browserScreenshotModelOutput,
	browserScreenshotResult,
} from "./browser-interaction-program";

const tabId = z.string().regex(/^[a-zA-Z0-9-]{1,128}$/);
const selector = z.string().min(1).max(1_000);
export const browserOpenInput = z.object({
	url: z
		.url({ protocol: /^https?$/ })
		.max(2_000)
		.refine((value) => {
			const url = new URL(value);
			return !url.username && !url.password;
		}),
});

// browser_execute returns `result` on success and `error` on failure.
const interactionResult = z.object({
	result: z.unknown().optional(),
	error: z.unknown().optional(),
	notice: z.string().optional(),
});

/**
 * Plain open, click, type and screenshot tools over the session's
 * browser_execute, so they run in its sandbox and share its browser, tabs
 * and lifecycle accounting. Page text is fenced as untrusted input.
 */
export function browserInteractionTools(
	tools: ToolSet,
	mode: BrowserInteractionMode,
): ToolSet {
	const execute = tools.browser_execute?.execute;
	if (!execute) return {};
	const run = async (
		action: BrowserInteractionAction,
		options: Parameters<typeof execute>[1],
	) => {
		const output = interactionResult.parse(
			await execute({ code: browserInteractionProgram(mode, action) }, options),
		);
		if (output.error !== undefined || output.result === undefined)
			throw new Error(
				[
					wrapUntrustedInput(
						String(output.error ?? "Browser action returned no result"),
						"browser",
					),
					output.notice,
				]
					.filter(Boolean)
					.join(" "),
			);
		return output;
	};
	const untrusted = (page: string | null | undefined) =>
		page ? { page: wrapUntrustedInput(page, "browser") } : {};
	return {
		browser_open: tool({
			description:
				"Open an HTTP(S) page in a new browser tab. Returns its tabId and the page: URL, title, visible text and its controls (form fields, buttons, links), each with a CSS selector. Pass the tabId and those selectors to browser_click, browser_type and browser_screenshot.",
			inputSchema: browserOpenInput,
			execute: async ({ url }, options) => {
				const output = await run({ kind: "open", url }, options);
				const opened = z
					.object({ tabId, page: z.string() })
					.parse(output.result);
				return {
					tabId: opened.tabId,
					...untrusted(opened.page),
					...(output.notice ? { notice: output.notice } : {}),
				};
			},
		}),
		browser_click: tool({
			description:
				"Click a visible element by CSS selector in a tab from browser_open: a button, link, checkbox or radio button. Clicking a submit button submits its form. Only submit when the person asked for it. Returns the page text and controls after clicking and indicates if the page navigated. This cloud browser cannot save downloads. For a download, ask the person to open the site in a Tedix Desktop tab on their Mac with the workspace open, download the file and choose Save to workspace Files.",
			inputSchema: z.object({ tabId, selector }),
			execute: async (input, options) => {
				const output = await run({ ...input, kind: "click" }, options);
				const clicked = z
					.object({ navigated: z.boolean(), page: z.string().nullable() })
					.parse(output.result);
				return {
					clicked: true,
					navigated: clicked.navigated,
					...untrusted(clicked.page),
				};
			},
		}),
		browser_type: tool({
			description:
				"Set the value of a visible form field by CSS selector, replacing what it holds: a text field or textarea, a number, date (2026-12-31) or time (14:30) field, or a dropdown, by the option's label. Passwords, codes and card details stay with the person: hand control back through request_browser_takeover.",
			inputSchema: z.object({
				tabId,
				selector,
				text: z.string().min(1).max(10_000),
			}),
			execute: async (input, options) => {
				await run({ ...input, kind: "type" }, options);
				return { typed: true };
			},
		}),
		browser_screenshot: tool({
			description:
				"Capture a tab as an image, with its URL, title, visible text and controls. Use it to read the page a form submission or click led to. To wait for content that appears late, pass a CSS selector for it as waitForSelector.",
			inputSchema: z.object({ tabId, waitForSelector: selector.optional() }),
			execute: async (input, options) => {
				const output = await run({ ...input, kind: "screenshot" }, options);
				const image = browserScreenshotResult.parse(output.result);
				return { ...image, page: wrapUntrustedInput(image.page, "browser") };
			},
			toModelOutput: browserScreenshotModelOutput,
		}),
	};
}
