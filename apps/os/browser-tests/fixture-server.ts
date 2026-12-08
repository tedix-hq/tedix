import type { SpawnOptions } from "bun";
import {
	waitForFixtureBrowser,
	waitForFixtureServer,
} from "../dev/fixture-server-readiness";

/**
 * The OS fixture server a browser spec runs against. With `OS_FIXTURE_ORIGIN`
 * set (by `run-specs.ts`), the spec reuses that server and leaves it running.
 * Otherwise it starts its own Vite dev server and stops it in `stop()`.
 */
export type FixtureServer = {
	origin: string;
	/** Exit code of an owned server; null while it runs or when it is shared. */
	exitCode(): number | null;
	exited?: Promise<number>;
	stop(): Promise<void>;
};

type Output = SpawnOptions.OptionsObject<
	SpawnOptions.Writable,
	SpawnOptions.Readable,
	SpawnOptions.Readable
>["stdout"];

/**
 * The port an owned fixture server listens on: `TEDIX_BROWSER_TEST_PORT` when
 * set, else a free one, so parallel jobs never collide on a fixed port.
 */
export function fixturePort(): string {
	const pinned = process.env.TEDIX_BROWSER_TEST_PORT;
	if (pinned) return pinned;
	const probe = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: () => new Response(),
	});
	const port = String(probe.port!);
	probe.stop();
	return port;
}

export async function startFixtureServer(
	readyPath = "/",
	{
		shared = true,
		productionReact = false,
		stdout = "inherit",
		stderr = "inherit",
	}: {
		/** False for a spec that writes fixture state other specs would see. */
		shared?: boolean;
		/** Use a dedicated server for timing checks against production React. */
		productionReact?: boolean;
		stdout?: Output;
		stderr?: Output;
	} = {},
): Promise<FixtureServer> {
	const external =
		shared && !productionReact ? process.env.OS_FIXTURE_ORIGIN : undefined;
	if (external) {
		const origin = external.replace(/\/$/, "");
		await waitForFixtureServer(`${origin}${readyPath}`);
		return { origin, exitCode: () => null, stop: async () => {} };
	}
	const port = fixturePort();
	const origin = `http://127.0.0.1:${port}`;
	// The fixture lane keeps its own optimize-deps store, so every suite pays a
	// cold full-graph bundle before the first page can finish loading.
	const deadline = performance.now() + 240_000;
	const remaining = () => {
		const milliseconds = deadline - performance.now();
		if (milliseconds <= 0)
			throw new Error(`Fixture server ${origin}: not ready within 240000ms`);
		return milliseconds;
	};
	const server = Bun.spawn(
		[
			"../../node_modules/.bin/vp",
			"dev",
			"--port",
			port,
			"--strictPort",
			"--host",
			"127.0.0.1",
		],
		{
			cwd: new URL("../", import.meta.url).pathname,
			env: {
				...process.env,
				TEDIX_BROWSER_FIXTURE: "1",
				...(productionReact && {
					NODE_ENV: "production",
					// The production client needs an explicit same-origin API URL.
					TEDIX_BUILD_API_URL: `${origin}/api`,
				}),
			},
			stdout,
			stderr,
			detached: true,
		},
	);
	// vp can launch Vite in a child. Both processes inherit the CI output pipes.
	function signalGroup(signal: NodeJS.Signals) {
		try {
			process.kill(-server.pid, signal);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
		}
	}
	// A fatal spec error can bypass finally, and exit hooks cannot await cleanup.
	const killOnExit = () => signalGroup("SIGKILL");
	process.once("exit", killOnExit);
	async function stop() {
		if (server.exitCode !== null) return;
		signalGroup("SIGTERM");
		let graceTimer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				server.exited,
				new Promise<void>((resolve) => {
					graceTimer = setTimeout(resolve, 5_000);
				}),
			]);
		} finally {
			clearTimeout(graceTimer);
		}
		killOnExit();
		await server.exited;
		process.off("exit", killOnExit);
	}
	try {
		await waitForFixtureServer(`${origin}${readyPath}`, {
			server,
			timeoutMs: remaining(),
		});
		// HTML is available before Vite's cold dependency scan and compilation.
		// Finish that work before concurrent specs spend their navigation budgets.
		// Individual fixtures may require the spec's request mocks, so use the
		// normal OS entry for bootstrap.
		await waitForFixtureBrowser(origin, remaining);
	} catch (error) {
		await stop();
		throw error;
	}
	return {
		origin,
		exitCode: () => server.exitCode,
		exited: server.exited,
		stop,
	};
}
