import { afterAll, expect, it } from "bun:test";
import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCursorLaneThread } from "./cursor-lane-thread";
import { AgentUnavailable } from "./agent-unavailable";
import {
	adapterConformance,
	type AdapterFixture,
} from "./agent-conformance.test-support";
import { cursorAdapter } from "./cursor-agent-adapter";

it("prepares and validates a Cursor chat without blocking runner timers", async () => {
	const directory = mkdtempSync(join(tmpdir(), "cursor-setup-"));
	const executable = join(directory, "agent");
	writeFileSync(
		executable,
		`#!${process.execPath}
await Bun.sleep(80);
const command = process.argv[2];
console.log(command === '--version' ? '1.2.3' : 'fictional-chat');
`,
	);
	chmodSync(executable, 0o700);
	let ticks = 0;
	const timer = setInterval(() => {
		ticks++;
	}, 5);
	try {
		const thread = await createCursorLaneThread(
			directory,
			"fictional",
			undefined,
			executable,
		);
		expect(ticks).toBeGreaterThan(5);
		expect(thread.thread.id).toBe("fictional-chat");
		const resumed = await createCursorLaneThread(
			directory,
			"fictional",
			thread.thread.id,
			executable,
		);
		expect(resumed.thread.id).toBe(thread.thread.id);
		await expect(
			createCursorLaneThread(directory, "fictional", "fictional", executable),
		).rejects.toThrow("session not found");
		await expect(
			createCursorLaneThread(directory, "fictional", undefined, executable, 5),
		).rejects.toBeInstanceOf(AgentUnavailable);
	} finally {
		clearInterval(timer);
		rmSync(directory, { recursive: true, force: true });
	}
});

const directories: string[] = [];
afterAll(() => {
	for (const directory of directories.splice(0))
		rmSync(directory, { recursive: true, force: true });
});

function conformanceFixture(): AdapterFixture {
	const directory = mkdtempSync(join(tmpdir(), "cursor-adapter-"));
	directories.push(directory);
	const file = (name: string) => join(directory, name);
	const count = (name: string) => {
		try {
			return readFileSync(file(name), "utf8").split("\n").filter(Boolean)
				.length;
		} catch {
			return 0;
		}
	};
	const executable = file("agent");
	writeFileSync(
		executable,
		`#!${process.execPath}
import { appendFileSync, existsSync, unlinkSync } from 'node:fs';
const file = (name) => ${JSON.stringify(directory)} + '/' + name;
const command = process.argv[2];
if (command === '--version') console.log('1.2.3');
else if (command === 'ls') console.log('fictional-chat');
else if (command === 'create-chat') {
 appendFileSync(file('setups'), 'setup\\n');
 if (existsSync(file('slow'))) { unlinkSync(file('slow')); await Bun.sleep(1500); }
 console.log('fictional-chat');
} else {
 appendFileSync(file('sends'), 'send\\n');
 console.log(JSON.stringify({type:'system',subtype:'init',session_id:'fictional-chat'}));
 const timer = setInterval(() => {
  if (!existsSync(file('complete'))) return;
  unlinkSync(file('complete')); clearInterval(timer);
  console.log(JSON.stringify({type:'assistant',message:{content:[{type:'text',text:'Answer'}]}}));
  console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'Answer'}));
 }, 10);
}`,
	);
	chmodSync(executable, 0o700);
	return {
		adapter: cursorAdapter({
			executable,
			turnDirectory: () => file("turns"),
			setupTimeoutMs: 1000,
			pollMs: 20,
		}),
		cwd: directory,
		model: "fictional",
		timeoutSetup: () => writeFileSync(file("slow"), ""),
		// A turn is delivered once its process starts; there is no separate reply to lose.
		loseSendReply() {},
		complete: () => writeFileSync(file("complete"), ""),
		request() {},
		sends: () => count("sends"),
		setups: () => count("setups"),
	};
}

adapterConformance("cursor", conformanceFixture);
