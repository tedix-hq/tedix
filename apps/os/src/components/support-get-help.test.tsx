import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";
import { setOsFormattingPreferences } from "@/lib/format";
import { SupportReportSchema } from "@tedix/api-contract/schemas/support";
const file = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", () => ({ osApi: { support: { file } } }));
vi.mock("@/components/kumo/checkbox", () => ({
	Checkbox: ({
		checked,
		onCheckedChange,
		label,
	}: {
		checked: boolean;
		onCheckedChange: (checked: boolean) => void;
		label: string;
	}) => (
		<button
			role="checkbox"
			aria-label={label}
			aria-checked={checked}
			onClick={() => onCheckedChange(!checked)}
		/>
	),
}));
import { SupportGetHelp } from "./support-get-help";
(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
describe("Get help consent preview", () => {
	it("previews the German payload and requires fresh approval when any shared data changes", async () => {
		setOsFormattingPreferences({ locale: "de-DE", timezone: null });
		const client = new QueryClient(),
			container = document.createElement("div");
		document.body.append(container);
		window.history.replaceState({}, "", "/apps/example?token=private#fragment");
		const root = createRoot(container);
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<SupportGetHelp organization="Example team" />
				</QueryClientProvider>,
			),
		);
		const button = (name: string) =>
			Array.from(document.querySelectorAll("button")).find(
				(x) => x.textContent === name,
			)!;
		try {
			await act(async () => button("Hilfe").click());
			await act(async () => await vi.dynamicImportSettled());
			await vi.waitFor(() =>
				expect(document.querySelector("textarea")).not.toBeNull(),
			);
			const fields = Array.from(
				document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
					"input:not([type=checkbox]),textarea",
				),
			);
			expect(fields.find((x) => x.value === "/apps/example")).toBeDefined();
			expect(document.body.textContent).not.toContain("token=private");
			expect(button("Anfrage senden").disabled).toBe(true);
			const set = (
				field: HTMLInputElement | HTMLTextAreaElement,
				value: string,
			) =>
				act(() => {
					const proto =
						field instanceof HTMLTextAreaElement
							? HTMLTextAreaElement.prototype
							: HTMLInputElement.prototype;
					Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(
						field,
						value,
					);
					field.dispatchEvent(new Event("input", { bubbles: true }));
				});
			set(fields[0]!, "Connection issue");
			set(fields[1]!, "Connect successfully");
			set(fields[2]!, "Cookie: private-session\nAn error appeared");
			await act(async () => button("Vorschau").click());
			const preview = document.querySelector(
				'[aria-label="Vorschau des Berichts"]',
			)!;
			const payload = SupportReportSchema.parse(
				JSON.parse(preview.querySelector("pre")!.textContent!),
			);
			expect(payload.language).toBe("de");
			expect(preview.querySelector("dl")?.textContent).toContain(
				"Sprache für die AntwortDeutsch",
			);
			expect(preview.querySelector("dl")?.textContent).toContain(
				payload.actual,
			);
			expect(preview.querySelector("dl")?.textContent).toContain(
				"Keine Diagnosedaten ausgewählt",
			);
			expect(document.querySelector("pre")?.textContent).toContain(
				"Cookie: [removed]",
			);
			expect(document.querySelector("pre")?.textContent).not.toContain(
				"private-session",
			);
			expect(document.querySelector("pre")?.textContent).not.toContain(
				"cookiesEnabled",
			);
			const approve = () =>
				document
					.querySelector<HTMLElement>(
						'[role="checkbox"][aria-label^="Ich stimme zu"]',
					)!
					.click();
			await act(async () => approve());
			expect(button("Anfrage senden").disabled).toBe(false);
			await act(async () =>
				document
					.querySelector<HTMLElement>(
						'[role="checkbox"][aria-label^="Dem Tedix-Support"]',
					)!
					.click(),
			);
			expect(button("Anfrage senden").disabled).toBe(true);
			expect(document.querySelector("pre")).toBeNull();
			await act(async () => button("Vorschau").click());
			expect(document.querySelector("dl")?.textContent).toContain(
				"Cookies im Browser erlaubt",
			);
			expect(document.querySelector("pre")?.textContent).toContain(
				"cookiesEnabled",
			);
			await act(async () => approve());
			expect(button("Anfrage senden").disabled).toBe(false);
			set(fields[0]!, "Updated report");
			expect(button("Anfrage senden").disabled).toBe(true);
			expect(file).not.toHaveBeenCalled();
		} finally {
			await act(async () => root.unmount());
			container.remove();
			client.clear();
			window.history.replaceState({}, "", "/");
			setOsFormattingPreferences({ locale: null, timezone: null });
		}
	});
});
