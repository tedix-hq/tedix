import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { linkedMacView, linkThisMac, refreshLinkedMac } from "./machine-link";

/** Runs the page script against a stand-in `fetch`, as the signed-in page would. */
function inPage(
	fetchStub: (url: string, init: RequestInit) => Promise<unknown>,
) {
	return (script: string) =>
		new Function("fetch", `return (${script});`)(fetchStub) as Promise<unknown>;
}

function withConfigDir<T>(run: () => Promise<T>): Promise<T> {
	const directory = mkdtempSync(join(tmpdir(), "tedix-link-test-"));
	const previous = process.env.TEDIX_CONFIG_DIR;
	process.env.TEDIX_CONFIG_DIR = directory;
	return run().finally(() => {
		if (previous === undefined) delete process.env.TEDIX_CONFIG_DIR;
		else process.env.TEDIX_CONFIG_DIR = previous;
		rmSync(directory, { recursive: true, force: true });
	});
}

test("a stalled link request stops with a plain message", () =>
	withConfigDir(async () => {
		const stalled = inPage(
			(_url, { signal }) =>
				new Promise((_resolve, reject) =>
					signal?.addEventListener("abort", () => reject(signal.reason)),
				),
		);
		await assert.rejects(linkThisMac(stalled, "Test Mac", 20), {
			message: /in time|timed out|too long/i,
		});
	}));

test("an unexpected success body does not show schema details", () =>
	withConfigDir(async () => {
		const odd = inPage(async () => ({
			ok: true,
			json: async () => ({ json: { organizationId: 7 } }),
		}));
		await assert.rejects(linkThisMac(odd, "Test Mac"), (error: Error) => {
			assert.equal(error.name, "Error");
			assert.match(error.message, /\S/);
			assert.doesNotMatch(error.message, /\{|invalid_type|organizationId/);
			return true;
		});
	}));

test("a canonical link gains its verified alias and check-in from its own device", () =>
	withConfigDir(async () => {
		const organizationId = "00000000-0000-4000-8000-000000000001";
		const alias = "org_example";
		const device = {
			deviceId: "00000000-0000-4000-8000-000000000002",
			name: "Studio (2)",
			linkedBy: { userId: "member", name: null },
			linkedAt: "2026-12-24T08:00:00.000Z",
			lastSeenAt: null,
			canRevoke: true,
		};
		const response = (json: unknown) => new Response(JSON.stringify({ json }));
		await linkThisMac(
			inPage(async () =>
				response({ organizationId, device, key: `tdxdev_${"a".repeat(43)}` }),
			),
			"Studio",
		);
		assert.equal(linkedMacView(alias), undefined);

		const otherDevice = {
			...device,
			deviceId: "00000000-0000-4000-8000-000000000003",
			lastSeenAt: "2026-12-25T09:00:00.000Z",
		};
		const checkedIn = { ...device, lastSeenAt: "2026-12-25T08:00:00.000Z" };
		await refreshLinkedMac(
			inPage(async () =>
				response({
					organization: {
						id: "00000000-0000-4000-8000-000000000004",
						descopeTenantId: "org_other",
					},
					devices: [checkedIn],
				}),
			),
		);
		assert.equal(linkedMacView("org_other"), undefined);
		assert.equal(linkedMacView(organizationId)?.lastSeenAt, null);
		await refreshLinkedMac(
			inPage(async (url) => {
				assert.equal(url, "/api/rpc/machines/listDevices");
				return response({
					organization: { id: organizationId, descopeTenantId: alias },
					devices: [otherDevice, checkedIn],
				});
			}),
		);
		const view = {
			name: device.name,
			linkedAt: device.linkedAt,
			lastSeenAt: checkedIn.lastSeenAt,
		};
		assert.deepEqual(linkedMacView(alias), view);
		assert.deepEqual(linkedMacView(organizationId), view);
		assert.equal(linkedMacView("org_other"), undefined);
	}));
