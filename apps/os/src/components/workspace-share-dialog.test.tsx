import { expect, it, vi } from "vite-plus/test";

vi.mock("@/lib/api", () => ({ osApi: {} }));

import { workspaceAddress } from "./workspace-share-dialog";

it("builds the workspace address without a key", () => {
	const workspaceId = "11111111-1111-4111-8111-111111111111";
	expect(workspaceAddress("https://os.example.test", workspaceId)).toBe(
		`https://os.example.test/shared/workspace/${workspaceId}`,
	);
});
