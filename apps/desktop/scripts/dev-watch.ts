import { spawn, type ChildProcess } from "node:child_process";
import { watch } from "node:fs";
import { once } from "node:events";

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

let app: ChildProcess | undefined;
let building = false;
let pending = true;
let timer: ReturnType<typeof setTimeout>;
let stopping = false;

async function reload() {
	if (building || stopping) return;
	building = true;
	try {
		while (pending && !stopping) {
			pending = false;
			const compile = spawn("bun", ["run", "compile"], { stdio: "inherit" });
			const [code] = await once(compile, "exit");
			if (code !== 0 || pending || stopping) continue;
			if (app && app.exitCode === null && app.signalCode === null) {
				const exited = once(app, "exit");
				app.kill();
				await exited;
			}
			if (!stopping) app = spawn("electron", ["."], { stdio: "inherit", env });
		}
	} finally {
		building = false;
	}
}

const changed = () => {
	pending = true;
	clearTimeout(timer);
	timer = setTimeout(() => void reload(), 150);
};
const watchers = [
	watch("src", { recursive: true }, changed),
	watch("assets", { recursive: true }, changed),
	watch(".", (_, file) => {
		if (file?.endsWith(".html") || file?.endsWith(".css")) changed();
	}),
];
for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.on(signal, () => {
		stopping = true;
		for (const watcher of watchers) watcher.close();
		clearTimeout(timer);
		app?.kill();
	});
}
const install = spawn("node", ["node_modules/electron/install.js"], {
	stdio: "inherit",
});
const [code] = await once(install, "exit");
if (code !== 0) process.exit(Number(code) || 1);
await reload();
