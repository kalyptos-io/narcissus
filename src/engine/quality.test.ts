import { describe, expect, it } from 'vitest';
import { MAX_PIXELS, MIN_BUDGET, pixelRatio, Quality } from './quality.ts';

const RANGE = [2_000_000, 6_000_000] as const;
const WIDE = [MIN_BUDGET, 16_000_000] as const;

/** frames ms apart for seconds from start, loaded splats of the plan loaded, all it may by default */
function frames(
	q: Quality,
	ms: number,
	seconds: number,
	start = 0,
	loaded?: number,
	work?: number
) {
	for (let now = start; now <= start + seconds * 1000; now += ms) {
		q.sample(ms, now, true, loaded ?? q.budget, work);
	}
	return start + seconds * 1000 + ms;
}

describe('quality', () => {
	it.each([0.5, 1, 2, 4, 8, 15])(
		'lowers the resolution of a fixed budget during sustained rendering at %s fps',
		(fps) => {
			const q = new Quality(4_000_000);
			const interval = 1000 / fps;
			frames(q, interval, Math.max(3, (4 * interval) / 1000));
			expect(q.scale).toBe(0.85);
			expect(q.budget).toBe(4_000_000);
		}
	);

	it('lowers the budget in proportion to hold 60 fps once under 50', () => {
		const q = new Quality(4_000_000, RANGE);
		frames(q, 25, 1.5);
		expect(q.budget).toBe(2_666_666);
		expect(q.scale).toBe(1);
	});

	it('lowers the budget not below the range', () => {
		const q = new Quality(4_000_000, RANGE);
		frames(q, 200, 10);
		expect(q.budget).toBe(2_000_000);
	});

	it('lowers the resolution once the budget is at the floor, and restores it first', () => {
		const q = new Quality(2_000_000, RANGE);
		let now = frames(q, 50, 2.5);
		expect(q.scale).toBe(0.85);
		now = frames(q, 16, 3, now);
		expect(q.scale).toBe(1);
		expect(q.budget).toBe(2_000_000);
		frames(q, 16, 2.5, now);
		expect(q.budget).toBe(2_500_000);
	});

	it('without gpu timings, raises the budget by a quarter after 2 s at 55 fps, up to the range', () => {
		const q = new Quality(4_000_000, RANGE);
		let now = frames(q, 16, 1.5);
		expect(q.budget).toBe(4_000_000);
		now = frames(q, 16, 1, now);
		expect(q.budget).toBe(5_000_000);
		frames(q, 16, 20, now);
		expect(q.budget).toBe(6_000_000);
	});

	it('raises only a budget whose pages are loaded, and holds between 50 and 55 fps', () => {
		const untaken = new Quality(4_000_000, RANGE);
		frames(untaken, 16, 10, 0, 3_000_000);
		expect(untaken.budget).toBe(4_000_000);
		const between = new Quality(4_000_000, RANGE);
		frames(between, 19, 20);
		expect(between.budget).toBe(4_000_000);
		expect(between.scale).toBe(1);
	});

	it('with gpu timings, raises the budget only while the work leaves room under 60 fps', () => {
		// a 100 Hz display holds the interval at 10 ms whatever the work
		const q = new Quality(4_000_000, WIDE);
		let now = frames(q, 10, 2.5, 0, undefined, 8);
		expect(q.budget).toBe(5_000_000);
		now = frames(q, 10, 10, now, undefined, 12);
		expect(q.budget).toBe(5_000_000);
		frames(q, 10, 2.5, now, undefined, 8);
		expect(q.budget).toBe(6_250_000);
	});

	it('with gpu timings, lowers the budget once the work passes a 60 fps frame', () => {
		const q = new Quality(8_000_000, WIDE);
		frames(q, 17, 1.5, 0, undefined, 19);
		// to the middle of the band the work is held in, 0.85 of a 60 fps frame
		expect(q.budget).toBe(Math.floor(((0.85 * 1000) / 60 / 19) * 8_000_000));
	});

	it('lowers the budget in proportion to hold a 30 fps target once under 25', () => {
		const q = new Quality(4_000_000, RANGE, 30);
		frames(q, 50, 1.5);
		expect(q.budget).toBe(2_666_666);
	});

	it('with gpu timings, holds at a 30 fps target a budget whose work a 60 fps target lowers', () => {
		const phone = new Quality(4_000_000, RANGE, 30);
		frames(phone, 33, 5, 0, undefined, 28);
		expect(phone.budget).toBe(4_000_000);
		const desk = new Quality(4_000_000, RANGE);
		frames(desk, 33, 1.5, 0, undefined, 28);
		expect(desk.budget).toBeLessThan(4_000_000);
	});

	it('holds steps up under a budget that was too slow, for a while', () => {
		const q = new Quality(8_000_000, WIDE);
		let now = frames(q, 25, 1.5);
		expect(q.budget).toBe(5_333_333);
		now = frames(q, 10, 20, now, undefined, 5);
		expect(q.budget).toBe(7_200_000);
		frames(q, 10, 30, now, undefined, 5);
		expect(q.budget).toBe(16_000_000);
	});

	it('caps the budget, below the range if need be', () => {
		const q = new Quality(8_000_000, [2_000_000, 16_000_000]);
		q.cap(6_000_000);
		expect(q.budget).toBe(6_000_000);
		frames(q, 10, 10, 0, undefined, 5);
		expect(q.budget).toBe(6_000_000);
		q.cap(1_000_000);
		expect(q.budget).toBe(1_000_000);
	});

	it('does not adapt from idle gaps, hidden frames, or isolated stalls', () => {
		const q = new Quality(2_000_000);
		for (let i = 0; i < 100; i++) q.sample(100, i * 1000, true, 0);
		for (let i = 0; i < 1000; i++) q.sample(100, 100_000 + i * 16, false, 0);
		frames(q, 10, 1, 200_000);
		q.sample(100, 201_016, true, 0);
		frames(q, 10, 1, 201_032);
		expect(q.scale).toBe(1);
	});

	it('caps canvas area using its own size and the quality scale', () => {
		const ratio = pixelRatio(3840, 2160, 2, 1);
		expect(3840 * 2160 * ratio ** 2).toBe(MAX_PIXELS);
		expect(pixelRatio(800, 600, 1, 0.5)).toBe(0.5);
	});
});
