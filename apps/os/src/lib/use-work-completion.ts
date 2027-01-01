import {
	onlineManager,
	type QueryClient,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useSyncExternalStore } from "react";
import type { GetWorkItemResult } from "@tedix/api-contract/schemas/work-item-detail";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { toast } from "@/components/kumo/toast";
import { OS_COPY } from "@/shared/os-copy";
import { germanCopy } from "@/shared/os-copy-de";
import { osApi } from "./api";
import { focusWhenDropped } from "./focus-when-dropped";
import { isUnavailableRead } from "./orpc-error";
import { osQuery } from "./os-query-options";
import { userProfileQueryOptions } from "./query-options/admin";
import { workItemDetailQueryOptions } from "./query-options/work-detail";
import {
	readWorkCompletion,
	subscribeWorkCompletion,
	workCompletionKey,
	writeWorkCompletion,
} from "./work-completion-storage";

export function showCompletedWork(client: QueryClient, workItem: WorkItem) {
	client.setQueryData<GetWorkItemResult>(
		workItemDetailQueryOptions(workItem.id).queryKey,
		(current) =>
			current && current.workItem.version <= workItem.version
				? { ...current, workItem, canComplete: false }
				: current,
	);
	focusWhenDropped();
	toast.success(OS_COPY.work.completeSaved);
	return client.invalidateQueries({ queryKey: osQuery.workItems.key() });
}

type Completion = {
	key: string;
	id: string;
	accountId: string;
	orgId: string;
	expectedVersion: number;
	stored: boolean;
};

function removeCompletion({ key, expectedVersion }: Completion) {
	try {
		if (readWorkCompletion(key) === expectedVersion)
			writeWorkCompletion(key, null);
	} catch {
		// A task already confirmed done stays done if local storage is unavailable.
	}
}

/** Resume plain completions when the same account opens the task again. */
export function useWorkCompletion(
	item: WorkItem | undefined,
	enabled: boolean,
) {
	const profile = useQuery({ ...userProfileQueryOptions(), enabled });
	const accountId = profile.data?.id;
	const id = item?.id;
	const orgId = item?.orgId;
	const key =
		enabled && accountId && orgId && id
			? workCompletionKey(orgId, accountId, id)
			: undefined;
	const version = useSyncExternalStore(subscribeWorkCompletion, () =>
		readWorkCompletion(key),
	);
	const client = useQueryClient();
	const { mutate, variables, isPending, isError, error } = useMutation({
		mutationFn: async (intent: Completion) => {
			const { key, id, accountId, orgId, expectedVersion, stored } = intent;
			// Another tab may have finished it or signed out during the retry delay.
			if (stored && readWorkCompletion(key) !== expectedVersion) return;
			return osApi.workItems.complete({
				id: "plain-completion",
				plainCompletion: { workItemId: id, accountId, orgId, expectedVersion },
			});
		},
		retry: (_count, failure) => isUnavailableRead(failure),
		onSuccess: (completed, intent) => {
			if (!completed) return;
			if (intent.stored) removeCompletion(intent);
			return showCompletedWork(client, completed);
		},
		onError: (_failure, intent) => {
			if (intent.stored) removeCompletion(intent);
			return client.invalidateQueries({ queryKey: osQuery.workItems.key() });
		},
	});
	useEffect(() => {
		if (!key || !accountId || !id || !orgId || version === null || isPending)
			return;
		const intent = {
			key,
			id,
			accountId,
			orgId,
			expectedVersion: version,
			stored: true,
		};
		if (item?.disposition === "completed") {
			removeCompletion(intent);
			toast.success(OS_COPY.work.completeSaved);
		} else {
			mutate(intent);
		}
	}, [
		key,
		accountId,
		id,
		orgId,
		version,
		item?.disposition,
		isPending,
		mutate,
	]);

	return {
		waiting: version !== null,
		pending: isPending && variables.key === key,
		error: isError && variables.key === key ? error : null,
		queue(expectedVersion: number) {
			if (!key || !accountId || !id || !orgId)
				throw new Error(
					germanCopy(
						"Could not verify your account. Try again when you're online.",
						"Dein Konto konnte nicht geprüft werden. Versuche es erneut, sobald du online bist.",
					),
				);
			if (readWorkCompletion(key) !== null) return;
			try {
				writeWorkCompletion(key, expectedVersion);
			} catch {
				if (!onlineManager.isOnline())
					throw new Error(
						germanCopy(
							"Could not keep this completion on this device. Try again when you're online.",
							"Der Aufgabenabschluss konnte auf diesem Gerät nicht gespeichert werden. Versuche es erneut, sobald du online bist.",
						),
					);
				mutate({ key, id, accountId, orgId, expectedVersion, stored: false });
			}
		},
	};
}
