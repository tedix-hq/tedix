import type { RunnerProvider } from "@tedix/api-contract/schemas/runner-providers";
import { Badge } from "@/components/kumo/badge";
import { Text } from "@/components/kumo/text";
import type { ProviderSummary } from "@/lib/runner-policy-providers-read";

/** How a person signs a machine back in to each agent's plan; Tedix never holds these logins. */
const signInSteps: Record<string, { command?: string; action?: string }> = {
	codex: { command: "codex login" },
	"claude-code": { command: "claude", action: "then type /login" },
	cursor: { command: "agent login" },
	antigravity: { action: "open Antigravity and connect your account" },
	devin: { action: "open Devin and connect your account" },
};

function SignInStep({
	executor,
	machine,
}: {
	executor: string | undefined;
	machine: string;
}) {
	const step = executor ? signInSteps[executor] : undefined;
	if (!step) return null;
	return (
		<Text as="span" role="caption" tone="secondary">
			To sign in, on {machine}{" "}
			{step.command ? (
				<>
					run{" "}
					<Text as="span" tone="mono">
						{step.command}
					</Text>
					{step.action ? `, ${step.action}` : ""}
				</>
			) : (
				step.action
			)}
		</Text>
	);
}

export function MachineList({
	provider,
	live,
}: {
	provider: RunnerProvider;
	live: ProviderSummary | undefined;
}) {
	const machines = live?.machines ?? [];
	if (machines.length === 0)
		return (
			<span>
				No machine reports this right now.{" "}
				{provider.kind === "local"
					? "Tedix only reads what your computers report."
					: "Tedix never holds these logins."}
			</span>
		);
	return (
		<ul className="grid gap-1">
			{machines.map((machine) => (
				<li key={machine.source} className="flex flex-wrap items-center gap-2">
					<Badge
						appearance="dot"
						variant={machine.connected ? "success" : "warning"}
					>
						{machine.source}
					</Badge>
					<Text as="span" role="caption" tone="secondary">
						{machine.connected ? "Ready" : "Not signed in"}
						{machine.plan ? ` · ${machine.plan}` : ""}
						{provider.kind === "local"
							? ` · ${machine.models.length} ${machine.models.length === 1 ? "model" : "models"}`
							: ""}
						{machine.version ? ` · ${provider.name} ${machine.version}` : ""}
						{machine.account ? ` · ${machine.account}` : ""}
					</Text>
					{machine.versionIssue && (
						<Badge variant="warning">
							{machine.versionIssue === "unsupported"
								? `Older than Tedix supports${machine.recommendedVersion ? ` · use ${machine.recommendedVersion}` : ""}`
								: `Update available${machine.recommendedVersion ? ` · ${machine.recommendedVersion}` : ""}`}
						</Badge>
					)}
					{!machine.connected && provider.kind === "subscription" && (
						<SignInStep
							executor={provider.executor ?? live?.directExecutor}
							machine={machine.machineName}
						/>
					)}
				</li>
			))}
		</ul>
	);
}
