import { INCLUDED_BILLING } from "@tedix/api-contract/schemas/runner-policy";
import type { RunnerProvider } from "@tedix/api-contract/schemas/runner-providers";
import type { ModelsDevModel } from "@tedix/api-contract/schemas/models-dev";
import { Checkbox } from "@/components/kumo/checkbox";
import { Text } from "@/components/kumo/text";
import { EFFORT_LABELS } from "@/lib/runner-policy";
import { PROVIDER_EFFORT_LEVELS } from "@/lib/runner-policy-provider-edits";
import type { ProviderSummary } from "@/lib/runner-policy-providers-read";
import { Fact, KeyFact, SpendFacts } from "./coding-models-overview-facts";
import { MachineList } from "./coding-models-overview-machines";
import { TestResult } from "./coding-models-overview-test-result";
import {
	MoreInfo,
	hasOwnCredential,
	type KeyHint,
	providerSecret,
	supportsChat,
	type ProviderSpend,
	type ProviderTestRun,
	type QueryState,
} from "./coding-models-shared";

/** Claude Code and Codex answer the chats of the person signed in to them. */
const answersOwnChats = ({ kind, executor }: RunnerProvider) =>
	kind === "subscription" &&
	(executor === "claude-code" || executor === "codex");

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

	return (
		<div className="grid gap-5">
			{test && (
				<TestResult
					test={test}
					provider={provider}
					canEdit={canEdit}
					busy={busy}
					onAddModels={onAddModels}
					onReplace={onReplace}
				/>
			)}
			<dl className="grid gap-3">
				<Fact term="Paid by">
					{/* A saved policy keeps the text it was saved with. */}
					{provider.kind === "tedix_included"
						? INCLUDED_BILLING
						: provider.billing}
				</Fact>
				<Fact term="Chat">
					{!supportsChat(provider) && !answersOwnChats(provider)
						? "Unsupported"
						: !provider.enabled
							? "Off"
							: supportsChat(provider)
								? "Available"
								: "In your own chats, on your computer"}
				</Fact>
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
				{hasOwnCredential(provider) && (
					<SpendFacts
						spend={spend}
						spendState={spendState}
						limit={provider.monthlySpendLimitUsd}
					/>
				)}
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
								Tedix only picks an effort turned on here for {provider.name}.
								Models without reasoning ignore it.
							</MoreInfo>
						</span>
					</Fact>
				)}
				{onCodingWork && (
					<Fact term="Agent access">
						{provider.useForCodingWork
							? "Automatic for coding tasks"
							: "Ask before each coding task"}
						<MoreInfo label="About agent access">
							{provider.useForCodingWork
								? `For coding tasks, a computer using ${provider.name} gets its temporary credential without asking you each time. Change this from the menu.`
								: `You approve temporary access to ${provider.name} for each coding task. Choose Allow automatic access in the menu to skip these requests.`}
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
