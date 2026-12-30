export function visibleSlideIndices(slides: readonly { skipped?: boolean }[]) {
	return slides.flatMap((slide, index) => (slide.skipped ? [] : [index]));
}

/** Indices still address the original deck, even when starting on a skipped slide. */
export function presentationNavigation(
	indices: readonly number[],
	index: number,
) {
	const position = indices.indexOf(index) + 1;
	const count = indices.length;
	return {
		position,
		count,
		label: position
			? `${position} / ${count}`
			: `Skipped slide · ${count} shown`,
		previous: indices.findLast((candidate) => candidate < index),
		next: indices.find((candidate) => candidate > index),
		first: indices[0],
		last: indices.at(-1),
	};
}

export function presentationKeyTarget(
	key: string,
	navigation: ReturnType<typeof presentationNavigation>,
) {
	switch (key) {
		case "ArrowRight":
		case "ArrowDown":
		case "PageDown":
		case " ":
			return navigation.next;
		case "ArrowLeft":
		case "ArrowUp":
		case "PageUp":
			return navigation.previous;
		case "Home":
			return navigation.first;
		case "End":
			return navigation.last;
	}
}
