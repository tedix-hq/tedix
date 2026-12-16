import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { SkillBundleImportDialog } from "./skill-bundle-import-dialog";

const skills = vi.hoisted(() => ({ validate: vi.fn(), record: vi.fn() }));

vi.mock("@/lib/api", () => ({ osApi: { skills } }));
vi.mock("@/lib/os-query-options", () => ({
	osQueryKeys: { skills: () => ["skills"] },
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it.each([
	{
		label: "shows a plain fallback when import loses its connection",
		rejection: new TypeError("Failed to fetch"),
		message: "Could not import the bundle. Try again.",
	},
	{
		label: "lists server validation issues when import is refused",
		rejection: {
			message: "Skill validation failed",
			data: {
				errors: [
					{
						code: "INVALID_NAME",
						message: "Use a lowercase skill name.",
						path: "SKILL.md",
					},
				],
			},
		},
		message: "Skill validation failed",
		issue: "INVALID_NAME: Use a lowercase skill name. (SKILL.md)",
	},
])("$label", async ({ rejection, message, issue }) => {
	skills.validate.mockResolvedValueOnce({ errors: [], warnings: [] });
	skills.record.mockRejectedValueOnce(rejection);
	const client = new QueryClient();
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const onClose = vi.fn();

	const findButton = (label: string) =>
		Array.from(document.querySelectorAll("button")).find(
			(button) => button.textContent?.trim() === label,
		);
	async function clickButton(label: string) {
		const button = await vi.waitFor(() => {
			const candidate = findButton(label);
			expect(candidate?.disabled).toBe(false);
			return candidate!;
		});
		await act(async () => button.click());
	}

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<SkillBundleImportDialog onClose={onClose} />
				</QueryClientProvider>,
			);
		});
		const input = document.querySelector(
			'input[aria-label="Skill bundle folder"]',
		)!;
		const file = new File(
			["---\nname: sample-skill\ndescription: Sort sample notes.\n---\n"],
			"SKILL.md",
		);
		Object.defineProperty(input, "files", { value: [file] });
		await act(async () => {
			input.dispatchEvent(new Event("change", { bubbles: true }));
		});
		await clickButton("Validate bundle");
		await clickButton("Import draft");

		await vi.waitFor(() => {
			const alert = document.querySelector('[role="alert"]');
			expect(alert?.textContent).toContain(message);
			expect(alert?.textContent).not.toContain("Failed to fetch");
			if (issue) expect(alert?.querySelector("li")?.textContent).toBe(issue);
		});
		expect(onClose).not.toHaveBeenCalled();
		expect(findButton("Import draft")?.disabled).toBe(false);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});
