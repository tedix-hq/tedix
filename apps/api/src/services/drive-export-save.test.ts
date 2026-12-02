import { describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../rpc/orpc";
import { saveDriveExport } from "./drive-export-save";

describe("Save an export to Google Drive", () => {
	it("uploads the file to the person's Drive and returns its link", async () => {
		const fetchImpl = vi.fn(
			async (url: string | URL | Request, init?: RequestInit) => {
				expect(String(url)).toContain(
					"https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart",
				);
				expect(init?.headers).toMatchObject({
					Authorization: "Bearer person-token",
				});
				const body = await new Response(init?.body).text();
				expect(body).toContain('{"name":"Budget.csv","mimeType":"text/csv"}');
				expect(body).toContain("month,total\njan,10");
				return Response.json({
					id: "drive-file-1",
					name: "Budget.csv",
					webViewLink: "https://drive.google.com/file/d/drive-file-1/view",
				});
			},
		) as unknown as typeof fetch;
		const saved = await saveDriveExport(
			{ env: {} } as BaseContext,
			{
				provider: "google-drive",
				connectionInstanceId: "00000000-0000-4000-8000-000000000003",
				fileName: "Budget.csv",
				mimeType: "text/csv",
				content: { encoding: "text", text: "month,total\njan,10" },
			},
			{
				resolveToken: async () => ({
					accessToken: "person-token",
					scopes: ["https://www.googleapis.com/auth/drive.file"],
				}),
				fetchImpl,
			},
		);
		expect(saved).toEqual({
			fileId: "drive-file-1",
			name: "Budget.csv",
			url: "https://drive.google.com/file/d/drive-file-1/view",
		});
	});
});

describe("Save an export to OneDrive", () => {
	const input = {
		provider: "microsoft-graph-files",
		connectionInstanceId: "00000000-0000-4000-8000-000000000003",
		fileName: "Q1/Q2 budget.xlsx",
		mimeType:
			"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
		content: { encoding: "base64", data: "AAH/" },
	} as const;
	const context = { env: {} } as BaseContext;

	it("creates a root file with the export bytes and keeps the renamed item's link", async () => {
		const webUrl = "https://example-my.sharepoint.com/personal/user/file";
		const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
			const endpoint = new URL(String(url));
			expect(endpoint.origin).toBe("https://graph.microsoft.com");
			expect(endpoint.pathname).toBe(
				"/v1.0/me/drive/root:/Q1_Q2%20budget.xlsx:/content",
			);
			expect(
				endpoint.searchParams.get("@microsoft.graph.conflictBehavior"),
			).toBe("rename");
			expect(init).toMatchObject({
				method: "PUT",
				redirect: "manual",
				headers: {
					Authorization: "Bearer person-token",
					"Content-Type": input.mimeType,
				},
			});
			const bytes = await new Response(init?.body).arrayBuffer();
			expect([...new Uint8Array(bytes)]).toEqual([0, 1, 255]);
			return Response.json(
				{ id: "graph-file", name: "Q1_Q2 budget 1.xlsx", webUrl },
				{ status: 201 },
			);
		});

		await expect(
			saveDriveExport(context, input, {
				resolveToken: async () => ({
					accessToken: "person-token",
					scopes: ["Files.ReadWrite"],
				}),
				fetchImpl,
			}),
		).resolves.toEqual({
			fileId: "graph-file",
			name: "Q1_Q2 budget 1.xlsx",
			url: webUrl,
		});
	});

	it("does not upload with a read-only Graph grant", async () => {
		const fetchImpl = vi.fn<typeof fetch>();
		await expect(
			saveDriveExport(context, input, {
				resolveToken: async () => ({
					accessToken: "person-token",
					scopes: ["Files.Read"],
				}),
				fetchImpl,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(fetchImpl).not.toHaveBeenCalled();
	});
});
