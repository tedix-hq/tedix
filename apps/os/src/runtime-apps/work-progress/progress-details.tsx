import { type ReactNode, useCallback } from "react";
import type { AppRuntimeFormatters } from "../../lib/app-runtime-formatting";
import { WaveChart } from "../../lib/work-wave-chart";
import type { Labels, Progress } from "./client";

type DetailProps = {
	data: Progress;
	labels: Labels;
	workLink: (id: string, title: string) => ReactNode;
};

function BlockerList({
	data,
	labels,
	workLink,
	id,
}: DetailProps & { id: string }) {
	return (
		<ul>
			{data.blockers
				.filter((edge) => edge.blockedId === id)
				.map((edge, index) => (
					<li key={edge.blockerId ?? index}>
						{edge.blockerId && edge.blockerTitle
							? workLink(edge.blockerId, edge.blockerTitle)
							: labels.outside}
					</li>
				))}
		</ul>
	);
}

export function WavesSection({
	data,
	labels,
	workLink,
	format,
}: DetailProps & { format: AppRuntimeFormatters }) {
	const formatWaveDate = useCallback(
		(value: string | number) => format.date(value, { dateStyle: "medium" }),
		[format],
	);
	return (
		<section>
			<h2>{labels.waves}</h2>
			{data.waves.length === 0 ? (
				<p>{labels.empty}</p>
			) : (
				<>
					{data.waves.some(
						(wave) =>
							wave.startedAt &&
							(wave.endedAt || wave.disposition === "accepted"),
					) && (
						<WaveChart
							waves={data.waves}
							now={Date.parse(data.readAt)}
							label={labels.waves}
							formatDate={formatWaveDate}
							compactLabels
						/>
					)}
					<div className="table">
						<table>
							<thead>
								<tr>
									{[labels.work, labels.start, labels.end, labels.blockers].map(
										(label) => (
											<th scope="col" key={label}>
												{label}
											</th>
										),
									)}
								</tr>
							</thead>
							<tbody>
								{data.waves.map((wave) => (
									<tr key={wave.id}>
										<th scope="row">{workLink(wave.id, wave.title)}</th>
										<td>
											{wave.startedAt ? (
												<time dateTime={wave.startedAt}>
													{formatWaveDate(wave.startedAt)}
												</time>
											) : (
												labels.unrecorded
											)}
										</td>
										<td>
											{wave.endedAt ? (
												<time dateTime={wave.endedAt}>
													{formatWaveDate(wave.endedAt)}
												</time>
											) : wave.startedAt && wave.disposition === "accepted" ? (
												labels.ongoing
											) : (
												labels.unrecorded
											)}
										</td>
										<td>
											<BlockerList
												data={data}
												labels={labels}
												workLink={workLink}
												id={wave.id}
											/>
										</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
				</>
			)}
		</section>
	);
}

export function AttentionSection({
	data,
	labels,
	workLink,
	signals,
}: DetailProps & { signals: Record<string, string> }) {
	return (
		<section>
			<h2>{labels.attention}</h2>
			{data.exceptions.length === 0 ? (
				<p>{labels.empty}</p>
			) : (
				<div className="table">
					<table>
						<thead>
							<tr>
								<th scope="col">{labels.work}</th>
								<th scope="col">{labels.attention}</th>
								<th scope="col">{labels.blockers}</th>
							</tr>
						</thead>
						<tbody>
							{data.exceptions.map((item) => (
								<tr key={item.id}>
									<th scope="row">{workLink(item.id, item.title)}</th>
									<td>
										{[
											...item.signalKinds.map((kind) => signals[kind]),
											...(item.landedUnverified
												? [labels.landedUnverified]
												: []),
										].join(", ")}
									</td>
									<td>
										<BlockerList
											data={data}
											labels={labels}
											workLink={workLink}
											id={item.id}
										/>
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
		</section>
	);
}
