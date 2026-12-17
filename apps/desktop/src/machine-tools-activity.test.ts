import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	machineToolAuditFile,
	machineToolsPaused,
	readMachineToolActivity,
	setMachineToolsPaused,
} from "./machine-tools-activity";

test("Desktop audits pause and resume without showing them as calls", async () => {
	const dir = mkdtempSync(join(tmpdir(), "tedix-machine-tools-test-"));
	try {
		setMachineToolsPaused(dir, true);
		assert.equal(machineToolsPaused(dir), true);
		setMachineToolsPaused(dir, true);

		const auditFile = machineToolAuditFile(dir);
		const call = {
			callId: "call-1",
			tool: "example_read",
			write: false,
			ok: true,
			startedAt: new Date().toISOString(),
			durationMs: 5,
		};
		appendFileSync(auditFile, `${JSON.stringify(call)}\n`);

		setMachineToolsPaused(dir, false);
		assert.equal(machineToolsPaused(dir), false);
		setMachineToolsPaused(dir, false);

		const [pause, loggedCall, resume, trailingLine, ...extraLines] =
			readFileSync(auditFile, "utf8").split("\n");
		assert.ok(pause && loggedCall && resume);
		assert.deepEqual(JSON.parse(loggedCall), call);
		assert.equal(trailingLine, "");
		assert.deepEqual(extraLines, []);
		for (const [line, kind] of [
			[pause, "pause"],
			[resume, "resume"],
		] as const) {
			const record = JSON.parse(line);
			assert.deepEqual(record, {
				kind,
				at: new Date(record.at).toISOString(),
				by: "desktop",
			});
		}
		assert.deepEqual(await readMachineToolActivity(dir), [call]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
