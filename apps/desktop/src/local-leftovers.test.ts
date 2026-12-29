/// <reference types="bun-types" />
import { expect, test } from "bun:test";
import {
	findLeftAgents,
	findLeftovers,
	FOLDER_TASK_START,
} from "./local-leftovers";

test("only what this app's earlier run left behind is stopped", () => {
	const state = "/Users/a/Library/Application Support/Tedix/Local Workspace";
	const other = state.replace("/Tedix/", "/Tedix Nightly/");
	const runtime = `${state}/runtime-0.1.1`;
	const launcher = "bin/bun scripts/run-local.ts --demo --no-install";
	expect(
		findLeftovers(
			[
				"  100     1 /Applications/Tedix.app/Contents/MacOS/Tedix",
				`  101   100 ${runtime}/bin/node --version`,
				`  201     1 ${runtime}/${launcher}`,
				`  202     1 node ${runtime}/node_modules/.bin/vp preview`,
				"  203   202 esbuild --service",
				`  204     1 ${runtime}/postgres/bin/postgres -D ${state}/workspace/pg`,
				"  205   204 postgres: checkpointer",
				`  301     1 ${other}/runtime-0.1.1/${launcher}`,
				`  302     1 vim ${runtime}/${launcher}`,
				"  303     1 bun scripts/run-local.ts --demo",
				"  304     1 node server.js --port 3000",
			].join("\n"),
			state,
			100,
		),
	).toEqual({ launchers: [201], servers: [202, 203], databases: [204] });
});

test("only a coding app that lost its Tedix is ended", () => {
	expect(
		findLeftAgents(
			[
				`  400     1 opencode run --auto ${FOLDER_TASK_START} Count the boxes`,
				`  401   100 claude -p ${FOLDER_TASK_START} Count the boxes`,
				"  402     1 claude -p Count the boxes",
			].join("\n"),
		),
	).toEqual([400]);
});
