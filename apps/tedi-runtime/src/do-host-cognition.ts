import { AgentTediDOMemoryMethods } from "./do-host-memory";
import type { RuntimeChannelsHost } from "./runtime-channels-host";
import {
	type PolicyCronReconcileReceipt,
	type RuntimeCronHost,
} from "./runtime-cron";
import {
	cronProtectionError,
	loadPolicyPackCronTemplates,
	maybeReconcileCrons,
	reconcilePolicyPackCrons,
	reconcilePolicyPackCronsNow,
} from "./policy-pack-crons";
import { type RuntimeFacetTurnsHost } from "./runtime-facet-turns";
import type { ActiveTurnBinding } from "./runtime-state";
import {
	runtimeParentTurns,
	type RuntimeParentTurnsHost,
} from "./runtime-parent-turns";
import { type RuntimeRepositoryHost } from "./runtime-repository";
import type { RuntimeToolAuthorityHost } from "./runtime-tool-authority";
import type { RuntimeTraceHost } from "./runtime-trace-host";
import { type RuntimeWorkflowHost } from "./runtime-workflow-host";
import type { RuntimeWorkstationHost } from "./runtime-workstation-host";
import type { PiTelegram } from "./pi-telegram";
import type { HttpPlatformClient } from "./brain/platform-client";
import type { CronTemplateLike } from "./cron-reconcile";
import { type CronBudgetSuppression } from "./cron-budget-control";
import { type ModelPolicySurface } from "./model-policy";
import { type TelegramChannelLike } from "./telegram-config";

/**
 * Host contracts and DO delegation for identity, governance, policy-pack
 * crons, and model policy.
 */
export abstract class AgentTediDOCognitionMethods extends AgentTediDOMemoryMethods {
	protected abstract parentTurnsHost(): RuntimeParentTurnsHost;
	protected abstract toolAuthorityHost(): RuntimeToolAuthorityHost;
	protected abstract cronHost(): RuntimeCronHost;
	protected abstract workstationHost(): RuntimeWorkstationHost;
	protected abstract repositoryHost(): RuntimeRepositoryHost;
	protected abstract facetTurnsHost(): RuntimeFacetTurnsHost;
	protected abstract workflowHost(): RuntimeWorkflowHost;
	protected abstract traceHost(): RuntimeTraceHost;
	protected abstract channelsHost(): RuntimeChannelsHost;

	protected async nativeTelegram(): Promise<PiTelegram | null> {
		return runtimeParentTurns.nativeTelegram.call(this.parentTurnsHost());
	}

	protected async cascadeCancelFanout(
		rootRunId: string,
		opts: { maxDepth?: number; maxTerminations?: number } = {},
	): Promise<{ terminated: string[] }> {
		return runtimeParentTurns.cascadeCancelFanout.call(
			this.parentTurnsHost(),
			rootRunId,
			opts,
		);
	}

	protected getMaxConcurrentWorkItems(): Promise<number> {
		return runtimeParentTurns.getMaxConcurrentWorkItems.call(
			this.parentTurnsHost(),
		);
	}

	protected clearActiveTurn(expected?: ActiveTurnBinding | null): void {
		return runtimeParentTurns.clearActiveTurn.call(
			this.parentTurnsHost(),
			expected,
		);
	}

	protected resolveIdentityFromD1(): Promise<{
		tediId: string;
		orgId: string;
		slug: string;
	} | null> {
		return runtimeParentTurns.resolveIdentityFromD1.call(
			this.parentTurnsHost(),
		);
	}

	protected async loadTelegramChannel(
		tediId: string,
	): Promise<TelegramChannelLike | null> {
		return runtimeParentTurns.loadTelegramChannel.call(
			this.parentTurnsHost(),
			tediId,
		);
	}

	protected async loadTediGovernance(tediId: string) {
		return runtimeParentTurns.loadTediGovernance.call(
			this.parentTurnsHost(),
			tediId,
		);
	}

	protected async getPlatformClient(): Promise<HttpPlatformClient | null> {
		return runtimeParentTurns.getPlatformClient.call(this.parentTurnsHost());
	}

	protected async ensureIdentity(
		hints?: Parameters<typeof runtimeParentTurns.ensureIdentity>[0],
		atStartup?: boolean,
	) {
		return runtimeParentTurns.ensureIdentity.call(
			this.parentTurnsHost(),
			hints,
			atStartup,
		);
	}

	protected maybeReconcileCrons(): void {
		return maybeReconcileCrons(this.cronHost());
	}

	protected async loadPolicyPackCronTemplates(
		tediId: string,
	): Promise<
		| { ok: true; templates: CronTemplateLike[] }
		| { ok: false; templates: CronTemplateLike[]; error: string }
	> {
		return loadPolicyPackCronTemplates(this.cronHost(), tediId);
	}

	protected async cronProtectionError(
		name: string | null | undefined,
		action: "remove" | "replace",
	): Promise<string | null> {
		return cronProtectionError(this.cronHost(), name, action);
	}

	protected reconcilePolicyPackCrons(
		options: { forceUpdate?: boolean } = {},
	): Promise<PolicyCronReconcileReceipt> {
		return reconcilePolicyPackCrons(this.cronHost(), options);
	}

	protected async reconcilePolicyPackCronsNow(
		options: { forceUpdate?: boolean } = {},
	): Promise<PolicyCronReconcileReceipt> {
		return reconcilePolicyPackCronsNow(this.cronHost(), options);
	}

	protected hintsFromHeaders(headers: Headers) {
		return runtimeParentTurns.hintsFromHeaders.call(
			this.parentTurnsHost(),
			headers,
		);
	}

	protected tediAigMetadata(
		source?: string,
		correlation?: Parameters<typeof runtimeParentTurns.tediAigMetadata>[1],
	) {
		return runtimeParentTurns.tediAigMetadata.call(
			this.parentTurnsHost(),
			source,
			correlation,
		);
	}

	protected async cronBudgetSuppression(): Promise<CronBudgetSuppression | null> {
		return runtimeParentTurns.cronBudgetSuppression.call(
			this.parentTurnsHost(),
		);
	}

	protected async suppressCronAfterBudgetFailure(
		workflowId: string,
		reason: string,
	): Promise<void> {
		return runtimeParentTurns.suppressCronAfterBudgetFailure.call(
			this.parentTurnsHost(),
			workflowId,
			reason,
		);
	}

	protected modelOverrideForSurface(
		surface: ModelPolicySurface,
	): { modelRef: string } | undefined {
		return runtimeParentTurns.modelOverrideForSurface.call(
			this.parentTurnsHost(),
			surface,
		);
	}

	protected modelOverrideForTurn(): { modelRef: string } | undefined {
		return runtimeParentTurns.modelOverrideForTurn.call(this.parentTurnsHost());
	}

	protected observerDeploymentForTurn(): string {
		return runtimeParentTurns.observerDeploymentForTurn.call(
			this.parentTurnsHost(),
		);
	}

	protected async ensureModelPolicy(): Promise<void> {
		return runtimeParentTurns.ensureModelPolicy.call(this.parentTurnsHost());
	}
}
