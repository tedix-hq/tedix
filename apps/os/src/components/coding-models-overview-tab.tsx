import { type RunnerProvider } from "@tedix/api-contract/schemas/runner-providers";
import type { ModelsDevModel } from "@tedix/api-contract/schemas/models-dev";
import { type ReactNode, useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import { formatUsd } from "@/lib/format";
import { absoluteTime } from "@/lib/time";
import { EFFORT_LABELS } from "@/lib/runner-policy";
import { describeProviderTest } from "@/lib/runner-policy-diff";
import { PROVIDER_EFFORT_LEVELS } from "@/lib/runner-policy-provider-edits";
import { type ProviderSummary } from "@/lib/runner-policy-providers-read";
import {
	MoreInfo,
	hasOwnCredential,
	type KeyHint,
	providerSecret,
	providerUse,
	type ProviderSpend,
	type ProviderTestRun,
	type QueryState,
} from "./coding-models-shared";
import { SpendBar } from "./coding-models-usage-tab";

function Fact({ term, children }: { term: string; children: ReactNode }) {
	return (
		<div className="grid gap-0.5 sm:grid-cols-[10rem_minmax(0,1fr)] sm:gap-4">
			<dt className="text-kumo-subtle type-tedix-label">{term}</dt>
			<dd className="m-0 flex min-w-0 flex-wrap items-center gap-2 break-words type-tedix-body">
				{children}
			</dd>
		</div>
	);
}

export function OverviewTab({
	id,
	provider,
	live,
	spend,
	spendState,
	keyHint,
	test,
	canEdit,
	busy,
	catalog,
	onCodingWork,
	onReplace,
	onEfforts,
	onAddModels,
}: {
	id: string;
	provider: RunnerProvider;
	live: ProviderSummary | undefined;
	spend: ProviderSpend | undefined;
	spendState: QueryState;
	keyHint: KeyHint;
	test: ProviderTestRun | null;
	canEdit: boolean;
	busy: boolean;
	catalog: ModelsDevModel[];
	onCodingWork?: () => void;
	onReplace?: () => void;
	onEfforts: (efforts: string[]) => void;
	onAddModels: (slugs: string[]) => void;
}) {
	const key = provider.apiKey;
	// What this provider's models support (models.dev); all levels when none is listed.
	const supported = new Set(
		catalog
			.filter((m) => m.modelId in provider.models)
			.flatMap((m) => m.reasoningEfforts),
	);
	const offerable = PROVIDER_EFFORT_LEVELS.filter(
		(level) =>
			provider.efforts.includes(level) ||
			supported.size === 0 ||
			supported.has(level),
	);
	const gateway = provider.gateway;
	const secret = providerSecret(provider);
	const limit = provider.monthlySpendLimitUsd;
	const usedFor = providerUse(provider);
	return (
		<div className="grid gap-5">
			{test && (
				<TestResult
					test={test}
					provider={provider}
					canEdit={canEdit}
					busy={busy}
					onAddModels={onAddModels}
				/>
			)}
			<dl className="grid gap-3">
				<Fact term="Paid by">{provider.billing}</Fact>
				<Fact term="Used for">{usedFor}</Fact>
				{secret && (
					<Fact term="Key">
						<KeyFact
							keyHint={keyHint}
							onReplace={canEdit ? onReplace : undefined}
							busy={busy}
						/>
						<MoreInfo label="Where the key is stored">
							Stored as the organization secret {secret}. Tedix shows only its
							last characters.
						</MoreInfo>
					</Fact>
				)}
				{key?.region && <Fact term="Region">{key.region}</Fact>}
				{key?.accountId && <Fact term="Account">{key.accountId}</Fact>}
				{key?.deployment && <Fact term="Deployment">{key.deployment}</Fact>}
				{key?.endpoint && <Fact term="Address">{key.endpoint}</Fact>}
				{gateway?.type === "cloudflare-ai-gateway" && (
					<Fact term="Gateway">
						{gateway.gatewayId} in account {gateway.accountId}
					</Fact>
				)}
				{gateway?.type === "openai-compatible" && (
					<Fact term="Address">{gateway.baseUrl}</Fact>
				)}
				{hasOwnCredential(provider) &&
					(spendState.isPending ? (
						<Fact term="This month">
							<Skeleton
								className="h-5 w-48"
								role="status"
								aria-busy="true"
								aria-label="Loading this month's usage"
							/>
						</Fact>
					) : spendState.isError ? (
						<Fact term="This month">
							<span>Usage could not be loaded</span>
							<Button
								size="sm"
								variant="outline"
								disabled={spendState.isFetching}
								onClick={() => spendState.refetch()}
							>
								Retry
							</Button>
						</Fact>
					) : (
						<>
							<Fact term="Last call">
								{spend?.lastSuccessAt
									? absoluteTime(spend.lastSuccessAt)
									: "None recorded this month"}
							</Fact>
							<Fact term="Last error">
								{spend?.lastErrorAt ? (
									<>
										{absoluteTime(spend.lastErrorAt)}
										<MoreInfo label="About the last error">
											The call asked for{" "}
											{spend.lastErrorModel ?? "an unknown model"}. Tedix
											records when calls fail, not the provider's message; see
											your provider's logs for the full error.
										</MoreInfo>
									</>
								) : (
									"None recorded this month"
								)}
							</Fact>
							<Fact term="This month">
								{limit !== undefined ? (
									<SpendBar costUsd={spend?.costUsd ?? 0} limitUsd={limit} />
								) : (
									<>{formatUsd(spend?.costUsd ?? 0)} · no spend limit</>
								)}
							</Fact>
						</>
					))}
				{provider.efforts.length > 0 && (
					<Fact term="Efforts">
						<span className="flex flex-wrap items-center gap-3">
							{offerable.map((level) => {
								const on = provider.efforts.includes(level);
								return (
									<label key={level} className="flex items-center gap-1.5">
										<Checkbox
											aria-label={`${EFFORT_LABELS[level] ?? level} effort`}
											checked={on}
											disabled={
												!canEdit ||
												busy ||
												(on && provider.efforts.length === 1)
											}
											onCheckedChange={(checked) =>
												onEfforts(
													checked === true
														? [...provider.efforts, level]
														: provider.efforts.filter((e) => e !== level),
												)
											}
										/>
										<Text as="span">{EFFORT_LABELS[level] ?? level}</Text>
									</label>
								);
							})}
							<MoreInfo label="About efforts">
								Clef only picks an effort turned on here for {provider.name}.
								Models without reasoning ignore it.
							</MoreInfo>
						</span>
					</Fact>
				)}
				{onCodingWork && (
					<Fact term="Coding Work">
						{provider.useForCodingWork
							? "Computers get its credential without asking"
							: "Each run asks you to approve its credential"}
						<MoreInfo label="About coding Work">
							{provider.useForCodingWork
								? `A computer working on a Work Item routed to ${provider.name} gets its temporary credential without asking you each time. Change this from the menu.`
								: `Each coding run routed to ${provider.name} asks you to approve its temporary credential. Choose Use for coding Work in the menu to decide once.`}
						</MoreInfo>
					</Fact>
				)}
				{(provider.kind === "subscription" || provider.kind === "local") && (
					<Fact term="Machines">
						<MachineList provider={provider} live={live} />
					</Fact>
				)}
				<Fact term="Provider ID">
					<Text as="span" tone="mono-secondary">
						{id}
					</Text>
				</Fact>
			</dl>
		</div>
	);
}

function KeyFact({
	keyHint,
	onReplace,
	busy,
}: {
	keyHint: KeyHint;
	onReplace?: () => void;
	busy: boolean;
}) {
	switch (keyHint.state) {
		case "hint":
			return (
				<Text as="span" tone="mono">
					{keyHint.hint ?? "Stored"}
				</Text>
			);
		case "loading":
			return (
				<Skeleton
					className="h-5 w-24"
					role="status"
					aria-busy="true"
					aria-label="Loading the key"
				/>
			);
		case "unavailable":
			return (
				<>
					<span>Key could not be loaded</span>
					<Button
						size="sm"
						variant="outline"
						disabled={keyHint.isFetching}
						onClick={keyHint.onRetry}
					>
						Try again
					</Button>
				</>
			);
		case "not_permitted":
			return <span>Only owners and admins see the hint</span>;
		case "missing":
			return (
				<>
					<Badge variant="warning">Missing</Badge>
					<span>Calls fail until you replace the key.</span>
					{onReplace && (
						<Button
							size="sm"
							variant="outline"
							disabled={busy}
							onClick={onReplace}
						>
							Replace key
						</Button>
					)}
				</>
			);
	}
}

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

function MachineList({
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

function TestResult({
	test,
	provider,
	canEdit,
	busy,
	onAddModels,
}: {
	test: ProviderTestRun;
	provider: RunnerProvider;
	canEdit: boolean;
	busy: boolean;
	onAddModels: (slugs: string[]) => void;
}) {
	const [picked, setPicked] = useState<Set<string>>(new Set());
	if (test.running)
		return (
			<Alert role="status">
				<AlertTitle>Testing the connection…</AlertTitle>
				<AlertDescription>
					Tedix makes one short call through {provider.name}.
				</AlertDescription>
			</Alert>
		);
	if (test.error)
		return (
			<Alert variant="destructive" role="status">
				<AlertTitle>The test did not run</AlertTitle>
				<AlertDescription>{test.error}</AlertDescription>
			</Alert>
		);
	if (!test.result) return null;
	const { status, models, calledModel } = test.result;
	const newModels = models.filter((model) => !(model in provider.models));
	return (
		<Alert variant={status === "ok" ? "default" : "destructive"} role="status">
			<AlertTitle>
				{status === "ok" ? "Connection works" : "Test failed"}
			</AlertTitle>
			<AlertDescription className="grid gap-2">
				<span>{describeProviderTest(status, models.length)}</span>
				{calledModel && <span>Test call used {calledModel}.</span>}
				{canEdit && newModels.length > 0 && (
					<>
						<div className="grid max-h-48 gap-1.5 overflow-y-auto">
							{newModels.map((model) => (
								<Checkbox
									key={model}
									label={model}
									checked={picked.has(model)}
									disabled={busy}
									onCheckedChange={(checked) =>
										setPicked((current) => {
											const next = new Set(current);
											if (checked) next.add(model);
											else next.delete(model);
											return next;
										})
									}
								/>
							))}
						</div>
						<div>
							<Button
								size="sm"
								disabled={busy || picked.size === 0}
								onClick={() => {
									onAddModels([...picked]);
									setPicked(new Set());
								}}
							>
								Turn on {picked.size || ""}{" "}
								{picked.size === 1 ? "model" : "models"}
							</Button>
						</div>
					</>
				)}
			</AlertDescription>
		</Alert>
	);
}
