import {
	useQueryClient,
	type QueryObserverResult,
} from "@tanstack/react-query";
import { createContext, useCallback, useContext, useState } from "react";
import { isUnavailableRead } from "@/lib/orpc-error";

type ReadStatus = Pick<
	QueryObserverResult,
	"error" | "failureReason" | "isFetching"
>;
type HomeOutage = { retry: () => Promise<void>; retrying: boolean };

export const HomeOutageContext = createContext<HomeOutage | null>(null);

export function useHomeOutageCovers(error: unknown): boolean {
	return useContext(HomeOutageContext) !== null && isUnavailableRead(error);
}

function unavailable(read: Pick<ReadStatus, "error" | "failureReason">) {
	return isUnavailableRead(read.failureReason ?? read.error);
}

export function useHomeOutage(
	onHome: boolean,
	profile: ReadStatus,
	connections: ReadStatus,
): HomeOutage | null {
	const client = useQueryClient();
	const [wasUnavailable, setWasUnavailable] = useState(false);
	const [retrying, setRetrying] = useState(false);
	// Two independent shell reads corroborate the outage. Keep the notice during
	// the retry, when an uncached query temporarily has no error or data.
	const outage =
		onHome &&
		((unavailable(profile) && unavailable(connections)) ||
			(wasUnavailable &&
				(retrying || profile.isFetching || connections.isFetching)));
	if (outage !== wasUnavailable) setWasUnavailable(outage);

	const retry = useCallback(async () => {
		setRetrying(true);
		try {
			await client.refetchQueries(
				{
					type: "active",
					predicate: ({ state }) =>
						unavailable({
							error: state.error,
							failureReason: state.fetchFailureReason,
						}),
				},
				{ cancelRefetch: false },
			);
		} finally {
			setRetrying(false);
		}
	}, [client]);

	return outage ? { retry, retrying } : null;
}
