import { useMutation, useQuery, type QueryClient } from "@tanstack/react-query";
import type { HomeRunSet } from "@tedix/api-contract/schemas/kernel-runs";
import { useRef, useState, type Dispatch, type SetStateAction } from "react";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import type { ChatTransportActions } from "@/lib/use-chat-transport";
import { childRunsActive } from "@/components/home-child-runs-panel";
import {
	homeMessagesQueryKey,
	homeChildRunTreeQueryKey,
	homeChildRunTreeQueryOptions,
	homeRunSetQueryKey,
	homeRunSteeringQueryOptions,
} from "@/lib/query-options/home";
import { controllableRun } from "@/components/chat-polling";
import { pollingBackoff } from "@/lib/polling-backoff";
import { chatDraftKey, restoreChatDraft } from "@/components/chat-transcript";

export function useChatRunControls({
	conversationId,
	runSet,
	pendingRunId,
	organizationId,
	transportActions,
	isCurrentSend,
	setDraft,
	refetchTranscript,
	queryClient,
	setPendingRunId,
}: {
	conversationId: string | null;
	runSet: HomeRunSet | undefined;
	pendingRunId: string | null;
	organizationId: string | undefined;
	transportActions: ChatTransportActions;
	isCurrentSend: (target: string) => boolean;
	setDraft: Dispatch<SetStateAction<string>>;
	refetchTranscript: () => void;
	queryClient: QueryClient;
	setPendingRunId: Dispatch<SetStateAction<string | null>>;
}) {
	const [steeringError, setSteeringError] = useState<string | null>(null);
	const pendingRun = controllableRun(runSet, pendingRunId);
	const steeringRunId =
		pendingRun &&
		(pendingRun.status === "queued" || pendingRun.status === "running")
			? pendingRun.id
			: null;
	const steeringTargetId =
		pendingRun?.id ??
		[...(runSet?.runs ?? [])].sort(
			(a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt),
		)[0]?.id;
	const steering = useQuery({
		...homeRunSteeringQueryOptions(steeringTargetId ?? "", organizationId),
		enabled: steeringTargetId != null,
		refetchInterval: (query) =>
			pollingBackoff(query, steeringRunId ? 5_000 : false, 30_000),
		refetchIntervalInBackground: false,
	});
	const queuedSteering =
		steering.data?.messages.filter((message) => message.status === "queued") ??
		[];
	const steeringRequestRef = useRef<{
		runId: string;
		content: string;
		idempotencyKey: string;
	} | null>(null);
	const steer = useMutation({
		mutationFn: async (input: {
			runId: string;
			content: string;
			idempotencyKey: string;
			conversationId: string;
		}) => {
			const result = await transportActions.steerRun({
				runId: input.runId,
				instruction: input.content,
				idempotencyKey: input.idempotencyKey,
			});
			const forward = result.run.metadata?.delegatedChildSteer as
				| { outcome?: string; error?: string }
				| undefined;
			if (forward?.outcome === "failed")
				throw new Error(
					forward.error ?? "The tedi did not accept the steering message.",
				);
			return result;
		},
		onSuccess: (_result, input) => {
			try {
				window.localStorage.removeItem(chatDraftKey(input.conversationId));
			} catch {
				/* Draft storage is optional. */
			}
			if (!isCurrentSend(input.conversationId)) return;
			setDraft("");
			steeringRequestRef.current = null;
			setSteeringError(null);
			void steering.refetch();
			refetchTranscript();
		},
		onError: (error, input) => {
			if (isCurrentSend(input.conversationId))
				setSteeringError(
					errorMessage(
						error,
						"Could not queue the message. Your draft is kept; try again.",
					),
				);
		},
	});
	const withdrawSteering = useMutation({
		mutationFn: async (input: { runId: string }) => {
			const target = conversationId;
			const { messages: withdrawn } = await transportActions.withdrawSteering(
				input.runId,
			);
			if (target && withdrawn.length) {
				const restore = (current: string) => {
					const restored = [
						...withdrawn.map((message) => message.content),
						current,
					]
						.filter(Boolean)
						.join("\n\n");
					try {
						window.localStorage.setItem(chatDraftKey(target), restored);
					} catch {
						/* Draft storage is optional. */
					}
					return restored;
				};
				if (isCurrentSend(target)) {
					setDraft(restore);
					void steering.refetch();
				} else restore(restoreChatDraft(window.localStorage, target));
			}
			if (steeringRequestRef.current?.runId === input.runId)
				steeringRequestRef.current = null;
		},
		onError: (error) =>
			setSteeringError(
				errorMessage(error, "Could not return queued messages. Try again."),
			),
	});
	const cancelRun = useMutation({
		mutationFn: async (input: { runId: string }) => {
			// Stop must still reach the runtime if draft restoration fails.
			await withdrawSteering.mutateAsync(input).catch(() => undefined);
			return transportActions.cancelRun(input);
		},
		onError: (error) =>
			setSteeringError(
				errorMessage(error, "Could not stop this run. Try again."),
			),
		onSuccess: () => {
			setSteeringError(null);
			void steering.refetch();
			refetchTranscript();
			void queryClient.invalidateQueries({
				queryKey: homeRunSetQueryKey(conversationId),
			});
		},
	});
	// A stalled delegation is stopped first: only a stopped or failed run
	// can be started again.
	const restartDelegation = useMutation({
		mutationFn: async (input: { runId: string }) => {
			await transportActions.cancelRun(input);
			return osApi.kernelRuntime.retryRun(input);
		},
		onSuccess: (result) => {
			setPendingRunId(result.newRunId);
		},
		onSettled: () => {
			queryClient.invalidateQueries({
				queryKey: homeRunSetQueryKey(conversationId),
			});
			queryClient.invalidateQueries({
				queryKey: homeMessagesQueryKey(conversationId),
			});
		},
	});
	const retryRun = useMutation({
		mutationFn: (input: { runId: string }) =>
			osApi.kernelRuntime.retryRun(input),
		onSuccess: (result) => {
			setPendingRunId(result.newRunId);
			queryClient.invalidateQueries({
				queryKey: homeRunSetQueryKey(conversationId),
			});
			queryClient.invalidateQueries({
				queryKey: homeMessagesQueryKey(conversationId),
			});
		},
	});

	const childRunTree = useQuery({
		...homeChildRunTreeQueryOptions(conversationId ?? ""),
		enabled: conversationId !== null,
		retry: false,
		refetchInterval: (query) =>
			pollingBackoff(
				query,
				// A delegation can start after an empty tree was cached.
				runSet?.activeRunIds.length || childRunsActive(query.state.data?.tree)
					? 5_000
					: false,
				30_000,
			),
		refetchIntervalInBackground: false,
	});
	const retryDelegation = useMutation({
		mutationFn: (input: { workItemId: string }) =>
			osApi.kernelRuntime.retryDelegation(input),
		onSettled: () => {
			queryClient.invalidateQueries({
				queryKey: homeChildRunTreeQueryKey(conversationId),
			});
			queryClient.invalidateQueries({
				queryKey: homeRunSetQueryKey(conversationId),
			});
		},
	});
	return {
		pendingRun,
		steeringRunId,
		steeringTargetId,
		steering,
		queuedSteering,
		steeringRequestRef,
		steer,
		steeringError,
		setSteeringError,
		withdrawSteering,
		cancelRun,
		restartDelegation,
		retryRun,
		childRunTree,
		retryDelegation,
	};
}
