import assert from "node:assert/strict";
import { Agent } from "agents";
import { logStorageResetsAtEntries } from "./storage-reset-log";

const reset = new Error(
	"Internal error in Durable Object storage caused object to be reset; reference = abc123",
);

abstract class Probe extends Agent {
	declare tediId: string;
	sync(value: number) {
		return value + 1;
	}
	async outer() {
		return this.inner();
	}
	async inner(): Promise<never> {
		throw reset;
	}
	async other() {
		throw new Error("ordinary failure");
	}
}

logStorageResetsAtEntries(Probe, "Probe", (probe) => ({
	tediId: probe.tediId,
}));

const logged: unknown[] = [];
const error = console.error;
console.error = (line: unknown) => logged.push(line);
try {
	// Agent's constructor needs a live object; the wrapped prototype does not.
	const probe = Object.assign(Object.create(Probe.prototype) as Probe, {
		ctx: { id: { toString: () => "object-hex" } },
		tediId: "tedi-1",
	});
	assert.equal(probe.sync(1), 2, "sync results pass through unchanged");
	await assert.rejects(probe.outer(), reset);
	await assert.rejects(probe.other(), /ordinary failure/);
} finally {
	console.error = error;
}
// One line per reset, naming the outermost entry rather than the inner call.
assert.deepEqual(logged, [
	{
		component: "tedi-runtime",
		event: "tedi.runtime.storage_reset",
		doClass: "Probe",
		entry: "outer",
		objectId: "object-hex",
		tediId: "tedi-1",
		reference: "abc123",
	},
]);
