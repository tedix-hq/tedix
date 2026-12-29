import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { withChatDefault } from "@tedix/api-contract/schemas/model-catalog-preferences";
import {
	canBeChatDefault,
	type ModelCatalogModel,
} from "@tedix/api-contract/schemas/model-catalog-projection";
import {
	ownModelName,
	runsOnOwnAi,
} from "@tedix/api-contract/schemas/model-fallback";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { OsRouterLink } from "@/components/kumo/link-provider";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { SettingsRow } from "@/components/kumo/settings-row";
import { osApi } from "@/lib/api";
import { modelPayerLabel } from "@/lib/model-selection";
import { errorMessage } from "@/lib/orpc-error";
import { osQueryKeys } from "@/lib/os-query-options";
import { organizationDetailQueryOptions } from "@/lib/query-options/admin";
import type { CodingModels } from "./use-coding-models";

const TEDIX_DEFAULT = "__tedix_default__";

const nameOf = (model: ModelCatalogModel) =>
	model.presentation?.displayName ?? model.label;

/** The organization's default chat model, also set under Chat models in its profile. */
export function NewChatModelSetting({ models }: { models: CodingModels }) {
	const {
		organizationId,
		canImport,
		chatCatalog,
		offerChatDefault,
		testedModel,
		closeChatDefaultOffer,
	} = models;
	const queryClient = useQueryClient();
	const detail = organizationDetailQueryOptions(organizationId ?? "");
	const organization = useQuery({ ...detail, enabled: !!organizationId });
	const save = useMutation({
		mutationFn: async (ref: string | null) => {
			if (!organizationId) throw new Error("No organization is selected.");
			// The profile page edits the same list; keep what was saved there.
			const { metadata } = await queryClient.fetchQuery({
				...detail,
				staleTime: 0,
			});
			await osApi.organizations.update({
				organizationId,
				metadata: {
					chatModels: withChatDefault(
						metadata?.chatModels,
						choices.find((model) => model.ref === ref) ?? null,
					),
				},
			});
		},
		onSuccess: async () => {
			closeChatDefaultOffer();
			await Promise.all([
				queryClient.invalidateQueries({
					queryKey: osQueryKeys.organizationDetail(),
				}),
				queryClient.invalidateQueries({ queryKey: osQueryKeys.modelCatalog() }),
			]);
		},
	});
	if (!organization.data || !chatCatalog.data) return null;

	const choices = chatCatalog.data.models.filter(canBeChatDefault);
	const saved = organization.data.metadata?.chatModels;
	const savedRef = saved?.defaultRef ?? null;
	const ownRef = chatCatalog.data.ownChatDefaultRef;
	const selected = choices.find(
		(model) =>
			model.ref === savedRef && (!ownRef || runsOnOwnAi(model.ref, model)),
	);
	const gone = savedRef !== null && !selected;
	const ownChoices = choices.filter((model) => runsOnOwnAi(model.ref, model));
	const own =
		ownChoices.find((model) => model.ref.endsWith(`/${testedModel}`)) ??
		ownChoices[0];
	const label = (value: unknown) =>
		value === TEDIX_DEFAULT || typeof value !== "string"
			? "Tedix’s default"
			: gone
				? `${ownModelName(value)} (not available)`
				: selected
					? `${nameOf(selected)} (${modelPayerLabel(selected)})`
					: value;

	return (
		<div className="grid min-w-0 gap-3">
			<SettingsRow
				title="New chats start with"
				description="Anyone can still pick another model in their chat. Your own AI also runs schedules that have no model of their own."
			>
				<Select
					value={savedRef ?? TEDIX_DEFAULT}
					disabled={!canImport || save.isPending}
					onValueChange={(value) => {
						if (value) save.mutate(value === TEDIX_DEFAULT ? null : value);
					}}
				>
					<SelectTrigger
						aria-label="New chats start with"
						size="sm"
						className="max-w-full"
					>
						<SelectValue>{label}</SelectValue>
					</SelectTrigger>
					<SelectContent>
						<SelectItem value={TEDIX_DEFAULT}>Tedix’s default</SelectItem>
						{choices.map((model) => (
							<SelectItem key={model.ref} value={model.ref}>
								{`${nameOf(model)} (${modelPayerLabel(model)})`}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			</SettingsRow>
			{gone && ownRef && (
				<Alert variant="warning" role="status">
					<AlertTitle>{`${ownModelName(savedRef)} is not available`}</AlertTitle>
					<AlertDescription>
						New chats say so and wait until the person picks a model. They do
						not use Tedix credits by themselves. Choose another model here.
					</AlertDescription>
				</Alert>
			)}
			{canImport && offerChatDefault && own && (
				<Alert role="status">
					<AlertTitle>{`Start new chats with ${nameOf(own)}?`}</AlertTitle>
					<AlertDescription className="grid gap-3">
						<span>
							It runs on your own AI. This is for everyone in your organization,
							and you can change it here at any time.
						</span>
						<span className="flex flex-wrap gap-2">
							<Button
								size="sm"
								variant="secondary"
								loading={save.isPending}
								onClick={() => save.mutate(own.ref)}
							>
								Start with it
							</Button>
							<Button
								size="sm"
								variant="secondary"
								disabled={save.isPending}
								onClick={closeChatDefaultOffer}
							>
								Keep as it is
							</Button>
						</span>
					</AlertDescription>
				</Alert>
			)}
			{save.isSuccess && selected && runsOnOwnAi(selected.ref, selected) && (
				<Alert role="status">
					<AlertTitle>{`New chats start with ${nameOf(selected)}`}</AlertTitle>
					<AlertDescription className="grid gap-3">
						<span>Send a short message to see it answer.</span>
						<span>
							<Button
								size="sm"
								variant="secondary"
								render={<OsRouterLink to="/chat" search={{}} />}
							>
								Open a new chat
							</Button>
						</span>
					</AlertDescription>
				</Alert>
			)}
			{save.isError && (
				<Alert variant="destructive">
					<AlertDescription>
						{errorMessage(save.error, "The choice could not be saved.")}
					</AlertDescription>
				</Alert>
			)}
		</div>
	);
}
