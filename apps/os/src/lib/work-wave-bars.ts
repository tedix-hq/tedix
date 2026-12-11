export type WorkWave = {
	title: string;
	disposition: string;
	startedAt: string | null;
	endedAt: string | null;
};

export function workWaveBars(waves: readonly WorkWave[], now: number) {
	return waves.flatMap((wave, index) => {
		const start = Date.parse(wave.startedAt ?? "");
		const end = wave.endedAt
			? Date.parse(wave.endedAt)
			: wave.disposition === "accepted"
				? now
				: Number.NaN;
		return Number.isFinite(start) && Number.isFinite(end) && end >= start
			? [[index, start, end]]
			: [];
	});
}
