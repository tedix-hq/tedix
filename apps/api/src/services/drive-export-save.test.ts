import { expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../rpc/orpc";
import { saveDriveExport } from "./drive-export-save";

it("does not upload with a read-only Graph grant", async () => {
	const fetchImpl = vi.fn<typeof fetch>();
	await expect(
		saveDriveExport(
			{ env: {} } as BaseContext,
			{
				provider: "microsoft-graph-files",
				connectionInstanceId: "00000000-0000-4000-8000-000000000003",
				fileName: "Q1/Q2 budget.xlsx",
				mimeType:
					"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
				content: { encoding: "base64", data: "AAH/" },
			},
			{
				resolveToken: async () => ({
					accessToken: "person-token",
					scopes: ["Files.Read"],
				}),
				fetchImpl,
			},
		),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	expect(fetchImpl).not.toHaveBeenCalled();
});
