import { Info } from "@phosphor-icons/react";
import { type RunnerProvider } from "@tedix/api-contract/schemas/runner-providers";
import type { ModelsDevModel } from "@tedix/api-contract/schemas/models-dev";
import { modelsDevProviderFor } from "@tedix/api-contract/utils/models-dev";
import { isCodingKeyVendor } from "@tedix/api-contract/utils/runner-providers";
import { type ReactNode } from "react";
import { Button } from "@/components/kumo/button";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/kumo/popover";
import { Text } from "@/components/kumo/text";
import { errorMessage } from "@/lib/orpc-error";
import { describeProviderTest } from "@/lib/runner-policy-diff";
import { gatewaySecretRef } from "@/lib/runner-policy-provider-edits";

/** Resolve the vendor once, including any gateway hostname lookup. */
export function catalogForProvider(
	models: readonly ModelsDevModel[],
	provider: Parameters<typeof modelsDevProviderFor>[0],
) {
	if (!models.length) return [];
	const vendor = modelsDevProviderFor(provider);
	return vendor ? models.filter((model) => model.provider === vendor) : [];
}

type ProviderTestStatus = Parameters<typeof describeProviderTest>[0];

export type ProviderSpend = {
	costUsd: number;
	calls: number;
	unpricedCalls?: number;
	lastSuccessAt: string | null;
	lastErrorAt: string | null;
	lastErrorModel: string | null;
	daily: { day: string; costUsd: number; calls: number }[];
	models: { model: string; tokens: number; calls: number; costUsd: number }[];
};

/** A connection test of one provider, started from its menu or its details. */
export type ProviderTestRun = {
	id: string;
	running: boolean;
	result?: {
		status: ProviderTestStatus;
		models: string[];
		/** The model the test call used. */
		calledModel?: string | null;
	};
	error?: string;
};

export function errorText(error: unknown) {
	return errorMessage(error, "The request failed. Try again.");
}

/** The organization secret a provider reads, by name only; never its value. */
export function providerSecret(provider: RunnerProvider) {
	if (provider.apiKey) return provider.apiKey.secretRef;
	if (provider.gateway) return gatewaySecretRef(provider.gateway);
	return undefined;
}

export function hasOwnCredential(provider: RunnerProvider) {
	return Boolean(
		(provider.kind === "api_key" && provider.apiKey) ||
		(provider.kind === "gateway" && provider.gateway),
	);
}

/** What chat and coding Work use this provider for. */
export function providerUse(provider: RunnerProvider) {
	if (provider.chatProviders?.length || provider.kind === "gateway")
		return provider.executor ? "Chat and coding" : "Chat";
	return "Coding";
}

export function offersCodingWork(provider: RunnerProvider) {
	return Boolean(
		provider.gateway ||
		(provider.kind === "api_key" &&
			provider.apiKey &&
			isCodingKeyVendor(provider.apiKey.vendor)),
	);
}

export type QueryState = {
	isPending: boolean;
	isError: boolean;
	error: unknown;
	isFetching: boolean;
	refetch: () => unknown;
};

/** What the viewer can see of a provider's stored key. */
export type KeyHint =
	| { state: "loading" | "not_permitted" | "missing" }
	| { state: "unavailable"; onRetry: () => void; isFetching: boolean }
	| { state: "hint"; hint: string | null };

/** A small "i" button that shows a secondary fact in a popover. */
export function MoreInfo({
	label,
	children,
}: {
	label: string;
	children: ReactNode;
}) {
	return (
		<Popover>
			<PopoverTrigger
				render={<Button size="icon-xs" variant="ghost" aria-label={label} />}
			>
				<Info aria-hidden size={14} />
			</PopoverTrigger>
			<PopoverContent className="max-w-80 p-3" align="start">
				<Text role="caption">{children}</Text>
			</PopoverContent>
		</Popover>
	);
}
