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
	providerUse,
	type ProviderSpend,
	type ProviderTestRun,
	type QueryState,
} from "./coding-models-shared";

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
