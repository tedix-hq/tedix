import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	organizationScopedAttemptStore,
	resolveCliTarget as resolveTarget,
} from "./organization-target";
import { createFileWorkAttemptStore } from "./work-attempt-store";

const configDir = mkdtempSync(join(tmpdir(), "tedix-org-target-"));
afterAll(() => rmSync(configDir, { recursive: true, force: true }));
const resolveCliTarget: typeof resolveTarget = (
	input,
	options = { configDir },
) => resolveTarget(input, options);

const url = "https://connect.mcp.tedix.dev/mcp";
const token = (selected: unknown) =>
	`x.${Buffer.from(JSON.stringify({ tedixSelectedOrganizations: selected })).toString("base64url")}.x`;
const base = {
	url,
	command: "work",
	environmentOrganization: "",
	workspace: "connect",
	accessToken: token(["org_tedix"]),
};

describe("CLI organization target", () => {
	test("a shared profile cannot load another organization's Work Attempt", () => {
		const store = createFileWorkAttemptStore({
			configDir: mkdtempSync(join(tmpdir(), "tedix-org-fence-")),
		});
		const key = {
			workspace: resolveCliTarget(base).workspace,
			actor: "credential",
			agentSession: "session",
			workItemId: "work",
		};
		const scopedStore = organizationScopedAttemptStore(store, key.workspace);
		scopedStore.set({ ...key, workspace: "connect" }, "attempt");
		expect(
			store.get({
				...key,
				workspace: resolveCliTarget({
					...base,
					accessToken: token(["org_sample"]),
				}).workspace,
			}),
		).toBeNull();
		expect(store.get(key)).toBe("attempt");
	});
});
