import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { OS_USES_FIXTURES } from "@/lib/api";
import { installLiveQueryUpdates } from "@/lib/live-changes";

/** Mounted once per signed-in tab. */
export function LiveQueryUpdates() {
	const client = useQueryClient();
	useEffect(() => {
		// The local sample data has no server to push anything.
		if (OS_USES_FIXTURES) return;
		return installLiveQueryUpdates(client);
	}, [client]);
	return null;
}
