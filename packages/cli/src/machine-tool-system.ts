import { readdir, readFile, statfs } from "node:fs/promises";
import { cpus, freemem, loadavg, totalmem, uptime } from "node:os";
import { join } from "node:path";
import { laneChildEnv } from "./lane-child-env";
import { laneCommand } from "./lane-command";
import { parseMacMemory } from "./machine-memory";
import { REGENERABLE_DIRECTORIES } from "./lane-retention-config";
import { runFolderStates } from "./lane-retention-runs";
import { cleanStorage, readStorage } from "./storage";
import { quickStorage } from "./storage-blocks";

/** How long the run folder walk may take before it reports what it has. */
const RUN_FOLDER_BUDGET_MS = 30_000;

export function machineSystemTools(
	configDir: string,
	home: string,
	env: NodeJS.ProcessEnv,
) {
	const base = laneChildEnv(env);

	/** Run folders of every runner grouped by state, with allocated bytes. */
	async function runFolderUsage() {
		const root = join(configDir, "dispatchers");
		const deadline = Date.now() + RUN_FOLDER_BUDGET_MS;
		const folders: Array<{
			runner: string;
			name: string;
			state: string;
			bytes: number;
		}> = [];
		let partial = false;
		for (const runner of (
			await readdir(root).catch(() => [] as string[])
		).sort()) {
			const states = runFolderStates(join(root, runner));
			if (!states.size) continue;
			const measured = await quickStorage(join(root, runner, "runs"), {
				unwalked: REGENERABLE_DIRECTORIES,
				deadline,
			});
			partial ||= measured.partial;
			for (const area of measured.areas.filter(({ name }) => states.has(name)))
				folders.push({
					runner,
					name: area.name,
					state: states.get(area.name) ?? "no-receipt",
					bytes: area.bytes,
				});
		}
		const byState = new Map<string, { folders: number; bytes: number }>();
		for (const { state, bytes } of folders) {
			const entry = byState.get(state) ?? { folders: 0, bytes: 0 };
			entry.folders += 1;
			entry.bytes += bytes;
			byState.set(state, entry);
		}
		return {
			byState: [...byState]
				.map(([state, entry]) => ({ state, ...entry }))
				.sort((a, b) => b.bytes - a.bytes),
			largest: folders.sort((a, b) => b.bytes - a.bytes).slice(0, 10),
			partial,
		};
	}

	async function machineHealth(): Promise<string> {
		const gb = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
		const admission = (bytes?: number) =>
			`Admission-available memory: ${bytes === undefined ? "unknown" : `${bytes} bytes (${(bytes / 1024 ** 3).toFixed(1)} GiB)`}`;
		const [one, five, fifteen] = loadavg().map((value) => value.toFixed(2));
		const lines = [
			`Load ${one} ${five} ${fifteen} (1, 5, 15 min) on ${cpus().length} cores; up ${Math.floor(uptime() / 3600)} h`,
		];
		if (process.platform === "darwin") {
			const commandOptions = { timeout: 10_000, env: base };
			const [vm, pressure, swap] = await Promise.all([
				laneCommand("/usr/bin/vm_stat", [], commandOptions),
				laneCommand("/usr/bin/memory_pressure", ["-Q"], commandOptions),
				laneCommand("/usr/sbin/sysctl", ["-n", "vm.swapusage"], commandOptions),
			]);
			const memory = vm.status === 0 ? parseMacMemory(vm.stdout) : undefined;
			const freePercent =
				pressure.status === 0
					? pressure.stdout.match(
							/System-wide memory free percentage:\s*(\d+)%/,
						)?.[1]
					: undefined;
			lines.push(
				memory
					? `Memory ${gb(memory.freeBytes)} free, ${gb(memory.inactiveBytes)} inactive, ${gb(memory.speculativeBytes)} speculative; ${gb(memory.freeBytes + memory.inactiveBytes)} free + inactive, of ${gb(totalmem())}`
					: `Memory ${gb(freemem())} free of ${gb(totalmem())}`,
				admission(memory?.availableBytes),
				`macOS memory_pressure free percentage: ${freePercent === undefined ? "unknown" : `${freePercent}%`}`,
				`Swap ${swap.stdout.replace(/\s+/g, " ").trim() || "unknown"}`,
			);
		} else {
			const info = await readFile("/proc/meminfo", "utf8").catch(() => "");
			const kb = (name: string) =>
				Number(new RegExp(`^${name}:\\s+(\\d+)`, "m").exec(info)?.[1] ?? 0) *
				1024;
			const freeBytes = freemem();
			lines.push(
				`Memory ${gb(freeBytes)} free, ${gb(kb("MemAvailable"))} available, of ${gb(totalmem())}`,
				admission(freeBytes),
				`Swap used ${gb(kb("SwapTotal") - kb("SwapFree"))} of ${gb(kb("SwapTotal"))}`,
			);
		}
		const disk = await statfs(home).catch(() => undefined);
		lines.push(
			disk
				? `Disk ${gb(disk.bavail * disk.bsize)} free of ${gb(disk.blocks * disk.bsize)} (home volume)`
				: "Disk unknown",
		);
		return lines.join("\n");
	}

	return {
		read_health: machineHealth,
		async read_storage() {
			const [report, runFolders] = await Promise.all([
				readStorage(env, configDir),
				runFolderUsage(),
			]);
			return JSON.stringify({ ...report, runFolders });
		},
		async clean_storage() {
			const report = await cleanStorage(env, configDir);
			if (report.errors.length)
				throw new Error(
					`Storage cleanup reclaimed ${report.reclaimedBytes} bytes and reported errors: ${report.errors.join("; ")}`,
				);
			return JSON.stringify(report);
		},
	};
}
