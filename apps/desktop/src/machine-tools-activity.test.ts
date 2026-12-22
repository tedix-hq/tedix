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

		const lines = readFileSync(auditFile, "utf8").split("\n");
		assert.equal(lines.pop(), "", "the next call must start on a new line");
		assert.equal(lines.length, 3);
		const [pause, loggedCall, resume] = lines.map((line) => JSON.parse(line));
		assert.equal(pause.kind, "pause");
		assert.deepEqual(loggedCall, call);
		assert.equal(resume.kind, "resume");
		for (const event of [pause, resume]) {
			assert.equal(event.by, "desktop");
			assert.ok(Number.isFinite(Date.parse(event.at)));
		}
		assert.deepEqual(await readMachineToolActivity(dir), [call]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
