import { expect, it } from "vite-plus/test";
import {
	cmsRestoreFenceResponse,
	cmsTemporarilyUnavailableResponse,
} from "./tenant-restore-fence";

it("tells a closed restore fence apart from a passing failure", async () => {
	const restore = cmsRestoreFenceResponse();
	const passing = cmsTemporarilyUnavailableResponse();
	expect(restore.status).toBe(503);
	expect(restore.headers.get("X-Tedix-Cms-Unavailable")).toBe("restore");
	expect(await passing.text()).not.toMatch(/restore/i);
});
