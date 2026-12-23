import { doctorChecks } from "./doctor-checks";
import type { CliOptions } from "./shared";

export async function runDoctor(options: CliOptions) {
	const checks = await doctorChecks(options);
	if (options.json) console.log(JSON.stringify(checks));
	else {
		for (const row of checks) {
			console.log(
				`${row.status}  ${row.name}: ${row.detail}\n    Next: ${row.next}`,
			);
			if (!("agents" in row) || !row.agents) continue;
			console.log("\nCoding agents");
			for (const { name, installed, probe, capabilities } of row.agents) {
				const facts = probe?.installed
					? [
							`signed in: ${probe.signedIn ?? "unknown"}`,
							`models: ${probe.models?.join(", ") ?? "unknown"}`,
							`quota: ${probe.quota?.map(({ model, remainingPercent }) => `${model} ${remainingPercent}%`).join(", ") ?? "unknown"}`,
						].join(", ")
					: probe
						? "agent unavailable"
						: "unknown";
				const declared = Object.entries(capabilities)
					.map(([key, value]) => `${key}=${value}`)
					.join(", ");
				console.log(
					`  ${name}: ${installed ? "installed" : "not installed"}\n    Probe: ${facts}\n    Capabilities: ${declared}`,
				);
			}
			console.log();
		}
	}
	return checks.some((row) => row.status === "fail") ? 1 : 0;
}
