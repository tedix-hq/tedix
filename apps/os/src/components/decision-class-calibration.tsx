import { LIVE_QUERY_META } from "@/lib/live-meta";
import { useQuery } from "@tanstack/react-query";
import { osQuery } from "@/lib/os-query-options";
import { LoadError } from "@/components/kumo/alert";
import { Text } from "@/components/kumo/text";

export function DecisionClassCalibration({ classId }: { classId: string }) {
	const calibration = useQuery({
		...osQuery.learningFeedback.getCalibration.queryOptions({
			input: { classId },
		}),
		staleTime: 30000,
		meta: LIVE_QUERY_META,
	});
	if (calibration.isError)
		return (
			<LoadError
				title="Calibration could not be loaded"
				error={calibration.error}
				onRetry={() => void calibration.refetch()}
				retrying={calibration.isFetching}
			/>
		);
	if (!calibration.data) return null;
	return <Text>{calibration.data.statement}</Text>;
}
