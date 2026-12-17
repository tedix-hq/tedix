import { describe, expect, it } from "vite-plus/test";
import { kernelWriteCardContent, kernelWriteSummary } from "./write-card";
import {
	renderKernelWriteReceipt,
	kernelOutputReceipt,
	boundKernelWriteEvidence,
} from "./write-receipt";

const id = "7c0723ef-fed7-4482-9454-4716ddfd5879";

describe("Home write approval summary", () => {
	it.each([
		{ cells: [], expected: "Update cells in “Budget”" },
		{ cells: [[]], expected: "Update cells in “Budget”" },
		{ cells: [[1], [2, 3]], expected: "Update cells A1:B2 in “Budget”" },
	])("summarizes sheet cells $cells", ({ cells, expected }) => {
		expect(
			kernelWriteSummary({
				toolName: "os.set_os_sheet_range",
				outputTitle: "Budget",
				args: { startRow: 0, startColumn: 0, cells },
			}),
		).toBe(expected);
	});

	it("explains member-first connections and the organization fallback before approval", () => {
		const content = kernelWriteCardContent({
			approvalRequestId: id,
			proposal: {
				appSlug: "fictional-mail",
				toolName: "mail__send_message",
				args: { to: "maya@example.com" },
			},
		});
		expect(content.split("### Details")[0]).toContain(
			"The write runs with your connection, or your organization’s connection if you have none.",
		);
	});

	it("names the created document and keeps markup out of its title", () => {
		const content = kernelWriteCardContent({
			approvalRequestId: id,
			proposal: {
				appSlug: "local-os",
				toolName: "os.create_os_output",
				args: { kind: "document", title: "**Project plan**\nDraft" },
			},
		});
		expect(content.split("\n")[0]).toBe(
			"Create document “Project plan Draft”.",
		);
	});
});

describe("Home saved-output receipt", () => {
	it.each(["os.create_os_output", "os__create_os_output"])(
		"links the returned output for %s without rendering tool-authored markup",
		(toolName) => {
			expect(
				renderKernelWriteReceipt({
					toolName,
					appSlug: "my-local-os-unified",
					data: {
						output: {
							id,
							kind: "document",
							title: "[Unsafe](https://example.com)",
						},
					},
				}),
			).toBe(`Saved your document. [Open document](/outputs/${id}).`);
		},
	);

	it("keeps tool-authored titles from becoming markup in edit receipts", () => {
		expect(
			renderKernelWriteReceipt({
				toolName: "os.patch_os_document",
				appSlug: "os",
				data: {
					output: {
						id,
						kind: "sheet",
						title: "[Unsafe](https://example.com)",
					},
				},
			}),
		).toBe(
			`Updated “Unsafehttps://example.com”. [Open sheet](/outputs/${id}).`,
		);
	});

	it.each([
		{ toolName: "provider.create_document", output: { id, kind: "document" } },
		{
			toolName: "provider.patch_os_document",
			output: { id, kind: "document", title: "x" },
		},
		{
			toolName: "os.create_os_output",
			output: { id: "../../settings", kind: "document" },
		},
		{ toolName: "os.create_os_output", output: { id, kind: "unknown" } },
		{ toolName: "os.create_os_output", output: null },
	])(
		"does not manufacture output links from unrelated or invalid results",
		({ toolName, output }) => {
			const receipt = renderKernelWriteReceipt({
				toolName,
				appSlug: "app",
				data: { output },
			});
			expect(receipt).toContain(`Executed ${toolName} on app:`);
			expect(receipt).not.toContain("](/outputs/");
		},
	);
});

describe("Home output authoring identity", () => {
	const revisionId = "8ce30f58-5a86-4e49-aea5-7a2dbccc34ea";
	const data = {
		output: { id, kind: "document" },
		revision: { id: revisionId, outputId: id },
	};
	it.each(["os.create_os_output", "os__create_os_output"])(
		"retains exact identity despite truncated result evidence for %s",
		(toolName) => {
			const result = {
				...data,
				rows: Array.from({ length: 10 }, () => ({
					a: "x".repeat(500),
					b: "y".repeat(500),
				})),
			};
			expect(
				boundKernelWriteEvidence({ appSlug: "local", toolName, data: result })
					?.data,
			).toMatchObject({ truncated: true });
			expect(kernelOutputReceipt({ toolName, data: result })).toEqual({
				outputId: id,
				revisionId,
			});
		},
	);
	it.each([
		{ toolName: "provider.create_document", data },
		{ toolName: "os.create_os_output", data: { output: data.output } },
		{
			toolName: "os.create_os_output",
			data: { ...data, revision: { id: revisionId, outputId: revisionId } },
		},
		{
			toolName: "os.create_os_output",
			data: { ...data, revision: { id: "not-a-uuid", outputId: id } },
		},
	])("does not infer lineage from unverified results", (input) => {
		expect(kernelOutputReceipt(input)).toBeNull();
	});
});

it("shows the factory dry-run owner, cadence and warnings before approval", () => {
	const content = kernelWriteCardContent({
		approvalRequestId: "sample-approval",
		proposal: {
			appSlug: "sample-tools",
			toolName: "projects.create_factory",
			args: { goal: "Summarise comments" },
			reasoning:
				"Preview: owner Sample operator; cron 17 8 * * * UTC; warning: choose an Output.",
		},
	});
	expect(content).toContain("owner Sample operator");
	expect(content).toContain("warning: choose an Output");
});
