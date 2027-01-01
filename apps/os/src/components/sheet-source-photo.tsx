import { useId, useState, type MouseEvent, type ReactNode } from "react";
import type {
	SheetCellSource,
	SheetPhotoLocator,
} from "@tedix/api-contract/schemas/os-sheet-source";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { copyText } from "@/hooks/use-copy-text";
import { sheetSourceHref } from "@/lib/sheet-source-link";

type Point = { x: number; y: number };
const center = { x: 50, y: 50 };

export function SheetSourcePhoto({
	src,
	alt,
	fileVersion,
	locator,
	children,
}: {
	src: string;
	alt: string;
	fileVersion?: Pick<SheetCellSource, "outputId" | "revision">;
	locator?: SheetPhotoLocator;
	children: ReactNode;
}) {
	const [showFull, setShowFull] = useState(false);
	const [selecting, setSelecting] = useState(false);
	const [corner, setCorner] = useState<Point>();
	const [cursor, setCursor] = useState<Point>();
	const [selection, setSelection] = useState<SheetPhotoLocator>();
	const instructions = useId();

	function selectCorner(event: MouseEvent<HTMLButtonElement>) {
		const box = event.currentTarget.getBoundingClientRect();
		const percent = (offset: number, size: number) =>
			Math.min(100, Math.max(0, (offset / size) * 100));
		const point =
			event.detail === 0
				? (cursor ?? center)
				: {
						x: percent(event.clientX - box.left, box.width),
						y: percent(event.clientY - box.top, box.height),
					};
		if (!corner) {
			setCorner(point);
			setSelection(undefined);
			return;
		}
		const x = Math.min(99, Math.floor(Math.min(corner.x, point.x)));
		const y = Math.min(99, Math.floor(Math.min(corner.y, point.y)));
		setSelection({
			kind: "image",
			x,
			y,
			width: Math.max(1, Math.ceil(Math.max(corner.x, point.x)) - x),
			height: Math.max(1, Math.ceil(Math.max(corner.y, point.y)) - y),
		});
		setCorner(undefined);
	}

	async function copyArea() {
		if (!selection || !fileVersion) return;
		const href = sheetSourceHref({ ...fileVersion, locator: selection });
		if (await copyText(new URL(href, window.location.origin).href))
			toast.success("Photo area link copied");
		else toast.error("Could not copy the link");
	}

	return (
		<div className="grid min-w-0 gap-2">
			{locator && (
				<Button
					className="justify-self-start max-sm:min-h-11"
					variant="outline"
					size="sm"
					onClick={() => setShowFull(!showFull)}
				>
					{showFull ? "Show selected area" : "Show full photo"}
				</Button>
			)}
			{fileVersion && (
				<div className="flex flex-wrap gap-2">
					<Button
						className="max-sm:min-h-11"
						variant="outline"
						size="sm"
						onClick={() => {
							setSelecting(!selecting);
							setCorner(undefined);
							setCursor(undefined);
							setSelection(undefined);
						}}
					>
						{selecting ? "Cancel selection" : "Select photo area"}
					</Button>
					{selecting && (
						<Button
							className="max-sm:min-h-11"
							size="sm"
							disabled={!selection}
							onClick={copyArea}
						>
							Copy photo area link
						</Button>
					)}
				</div>
			)}
			{locator && !showFull ? (
				<PhotoCrop key={src} src={src} alt={alt} locator={locator} />
			) : selecting ? (
				<>
					<Text id={instructions} as="p" role="body" aria-live="polite">
						{corner
							? "Choose the opposite corner."
							: selection
								? "Copy the link to share this area or attach it as a source in a Sheet."
								: "Click or tap two opposite corners of the area you want to share."}
					</Text>
					<Button
						type="button"
						variant="ghost"
						multiline
						className="relative block w-fit max-w-full overflow-hidden !cursor-crosshair !p-0"
						aria-label="Choose a corner of the photo. Use arrow keys to move and Enter to select."
						aria-describedby={instructions}
						onClick={selectCorner}
						onKeyDown={(event) => {
							const step = event.shiftKey ? 10 : 1;
							const dx =
								Number(event.key === "ArrowRight") -
								Number(event.key === "ArrowLeft");
							const dy =
								Number(event.key === "ArrowDown") -
								Number(event.key === "ArrowUp");
							if (!dx && !dy) return;
							event.preventDefault();
							setCursor(({ x, y } = center) => ({
								x: Math.min(100, Math.max(0, x + dx * step)),
								y: Math.min(100, Math.max(0, y + dy * step)),
							}));
						}}
					>
						<img
							src={src}
							alt={alt}
							draggable={false}
							className="block max-h-[65vh] max-w-full select-none"
						/>
						{corner && (
							<span
								aria-hidden="true"
								className="pointer-events-none absolute size-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white ring-2 ring-black"
								style={{ left: `${corner.x}%`, top: `${corner.y}%` }}
							/>
						)}
						{cursor && (
							<span
								aria-hidden="true"
								className="pointer-events-none absolute size-3 -translate-x-1/2 -translate-y-1/2 border border-black bg-white"
								style={{ left: `${cursor.x}%`, top: `${cursor.y}%` }}
							/>
						)}
						{selection && (
							<span
								aria-hidden="true"
								className="pointer-events-none absolute border-2 border-white ring-2 ring-black"
								style={{
									left: `${selection.x}%`,
									top: `${selection.y}%`,
									width: `${selection.width}%`,
									height: `${selection.height}%`,
								}}
							/>
						)}
					</Button>
				</>
			) : (
				children
			)}
		</div>
	);
}

function PhotoCrop({
	src,
	alt,
	locator: { x, y, width, height },
}: {
	src: string;
	alt: string;
	locator: SheetPhotoLocator;
}) {
	const [ratio, setRatio] = useState<number>();
	const [failed, setFailed] = useState(false);
	if (failed)
		return (
			<Text as="p" role="body">
				This photo could not be loaded.
			</Text>
		);
	const cropRatio = ratio && (ratio * width) / height;
	return (
		<div
			data-photo-crop=""
			className="relative overflow-hidden rounded-lg"
			style={{
				aspectRatio: cropRatio,
				width: cropRatio ? `min(100%, ${65 * cropRatio}vh)` : "0",
			}}
		>
			<img
				src={src}
				alt={`Selected area of ${alt}`}
				className="absolute block h-auto max-w-none"
				style={{
					width: `${10000 / width}%`,
					left: `${(-100 * x) / width}%`,
					top: `${(-100 * y) / height}%`,
				}}
				onLoad={({ currentTarget }) =>
					setRatio(currentTarget.naturalWidth / currentTarget.naturalHeight)
				}
				onError={() => setFailed(true)}
			/>
		</div>
	);
}
