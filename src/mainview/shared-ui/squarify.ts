/**
 * @file squarify.ts
 * @description Squarified treemap layout algorithm for proportional disk-usage visualization.
 * @architecture Pure geometry utility consumed by storage treemap views and tested by `squarify.test.ts`.
 * @agent_note Filters out non-positive or non-finite values and sorts descending before tiling; returns `[]` for empty or zero-area inputs.
 */

/** Input node for treemap layout. */
export interface SquarifyInput {
	id: string;
	value: number;
}

export interface SquarifyRect<T extends SquarifyInput> {
	item: T;
	x: number;
	y: number;
	w: number;
	h: number;
}

function worstAspect(row: number[], shortSide: number): number {
	if (row.length === 0 || shortSide <= 0) return Number.POSITIVE_INFINITY;
	const sum = row.reduce((a, b) => a + b, 0);
	const maxVal = Math.max(...row);
	const minVal = Math.min(...row);
	if (sum <= 0 || minVal <= 0) return Number.POSITIVE_INFINITY;
	const s2 = shortSide * shortSide;
	const sum2 = sum * sum;
	return Math.max((s2 * maxVal) / sum2, sum2 / (s2 * minVal));
}

/**
 * Computes a squarified treemap layout for weighted items within a bounding rectangle.
 * @param items - Input items with positive numeric weights.
 * @param width - Container width in pixels.
 * @param height - Container height in pixels.
 * @returns Positioned {@link SquarifyRect} entries filling the container proportionally.
 */
export function computeSquarifiedTreemap<T extends SquarifyInput>(
	items: T[],
	width: number,
	height: number,
): Array<SquarifyRect<T>> {
	const positive = items
		.filter((i) => Number.isFinite(i.value) && i.value > 0)
		.sort((a, b) => b.value - a.value);

	if (positive.length === 0 || width <= 0 || height <= 0) {
		return [];
	}

	const totalValue = positive.reduce((s, i) => s + i.value, 0);
	const totalArea = width * height;
	const scaled = positive.map((item) => ({
		item,
		area: (item.value / totalValue) * totalArea,
	}));

	const rects: Array<SquarifyRect<T>> = [];
	let x = 0;
	let y = 0;
	let w = width;
	let h = height;

	let idx = 0;
	while (idx < scaled.length) {
		const row: typeof scaled = [];
		const shortSide = Math.min(w, h);
		let bestWorst = Number.POSITIVE_INFINITY;

		while (idx < scaled.length) {
			const candidate = scaled[idx];
			if (!candidate) break;
			const nextAreas = [...row.map((r) => r.area), candidate.area];
			const nextWorst = worstAspect(nextAreas, shortSide);
			if (row.length === 0 || nextWorst <= bestWorst) {
				row.push(candidate);
				bestWorst = nextWorst;
				idx += 1;
			} else {
				break;
			}
		}

		const rowArea = row.reduce((s, r) => s + r.area, 0);
		if (w >= h) {
			// Vertical slice on the left
			const sliceW = h > 0 ? rowArea / h : 0;
			let curY = y;
			for (const entry of row) {
				const rectH = sliceW > 0 ? entry.area / sliceW : 0;
				rects.push({
					item: entry.item,
					x,
					y: curY,
					w: Math.max(0, sliceW),
					h: Math.max(0, rectH),
				});
				curY += rectH;
			}
			x += sliceW;
			w = Math.max(0, w - sliceW);
		} else {
			// Horizontal slice on the top
			const sliceH = w > 0 ? rowArea / w : 0;
			let curX = x;
			for (const entry of row) {
				const rectW = sliceH > 0 ? entry.area / sliceH : 0;
				rects.push({
					item: entry.item,
					x: curX,
					y,
					w: Math.max(0, rectW),
					h: Math.max(0, sliceH),
				});
				curX += rectW;
			}
			y += sliceH;
			h = Math.max(0, h - sliceH);
		}
	}

	return rects;
}
