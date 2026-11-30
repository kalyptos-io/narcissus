export const MIN_BUDGET = 500_000;
export const MAX_PIXELS = 1920 * 1080;
const SCALES = [1, 0.85];
/** the frame rate held by default */
const TARGET_FPS = 60;
/** share of the target frame rate under which detail goes */
const SLOW = 5 / 6;
/** without gpu timings, share of the target frame rate at which detail may come back */
const FAST = 11 / 12;
/** share of a target frame the gpu and the cpu may take before detail comes back; past all of it, detail goes */
const HEADROOM = 0.7;
/** ms of slow frames before a step down, and of fast ones before a step up */
const SLOW_MS = 1000;
const FAST_MS = 2000;
/** a step up's factor */
const GROWTH = 1.25;
/** share of the budget loaded before it grows: before that, frame times miss the pages still to come */
const TAKEN = 0.9;
/** ms a step down keeps steps up below CEILING of the budget it left, so they do not swing back */
const CEILING_MS = 30_000;
const CEILING = 0.9;

export function pixelRatio(width: number, height: number, ratio: number, scale: number): number {
	return Math.min(ratio, Math.sqrt(MAX_PIXELS / Math.max(1, width * height))) * scale;
}

export function percentile(values: readonly number[], fraction: number): number {
	if (!values.length) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.ceil(sorted.length * fraction) - 1];
}

/** holds about its target frame rate with the budget first, within range, then the render scale */
export class Quality {
	#scale = 0;
	#budget: number;
	#min: number;
	#max: number;
	/** ms of a frame at the target frame rate */
	#frame: number;
	#samples: { time: number; ms: number; work: number }[] = [];
	#last = -Infinity;
	#slow = 0;
	#fast = 0;
	#ceiling = Infinity;
	#ceilingUntil = -Infinity;

	/** budget alone stays fixed; fps, the frame rate held */
	constructor(
		budget: number,
		[min, max]: readonly [number, number] = [budget, budget],
		fps = TARGET_FPS
	) {
		this.#frame = 1000 / fps;
		this.#min = min;
		this.#max = Math.max(min, max);
		this.#budget = Math.min(this.#max, Math.max(this.#min, budget));
	}

	get scale(): number {
		return SCALES[this.#scale];
	}

	/** splats a frame may draw */
	get budget(): number {
		return this.#budget;
	}

	full(): void {
		this.#scale = 0;
		this.#reset();
	}

	/** most splats a frame may draw from now on, below the range if need be; the budget follows */
	cap(most: number): void {
		this.#max = Math.max(1, Math.min(this.#max, Math.floor(most)));
		this.#min = Math.min(this.#min, this.#max);
		this.#budget = Math.min(this.#budget, this.#max);
		this.#reset();
	}

	#reset(): void {
		this.#samples = [];
		this.#slow = 0;
		this.#fast = 0;
		this.#last = -Infinity;
	}

	/**
	 * ms since the last frame; loaded, the splats of the plan loaded; work, the frame's gpu or cpu ms,
	 * whichever is longer, NaN without gpu timings; true when the scale or budget changed
	 */
	sample(ms: number, now: number, consecutive: boolean, loaded: number, work = NaN): boolean {
		if (
			!consecutive ||
			now - this.#last > Math.max(250, 2 * ms) ||
			!Number.isFinite(ms) ||
			ms <= 0
		) {
			this.#reset();
			this.#last = now;
			return false;
		}
		const elapsed = Math.max(0, now - this.#last);
		this.#last = now;
		this.#samples.push({ time: now, ms, work });
		this.#samples = this.#samples.filter((s) => now - s.time <= Math.max(1000, 2 * ms));
		if (now - this.#samples[0].time < 300) return false;
		const mean = this.#samples.reduce((sum, s) => sum + s.ms, 0) / this.#samples.length;
		const busy = this.#samples.reduce((sum, s) => sum + s.work, 0) / this.#samples.length;
		const frame = this.#frame;
		const slow = mean > frame / SLOW || busy > frame;
		// the display's refresh bounds the interval, so only the work shows the room under it
		const fast = Number.isNaN(busy) ? mean <= frame / FAST : !slow && busy <= HEADROOM * frame;
		this.#slow = slow ? this.#slow + elapsed : 0;
		this.#fast = fast ? this.#fast + elapsed : 0;
		if (this.#slow >= SLOW_MS) {
			if (this.#budget > this.#min) {
				// frame time follows the budget, so it shrinks in proportion: the interval to a target
				// frame, the work to the middle of the band between headroom and a whole frame
				const middle = ((1 + HEADROOM) / 2) * frame;
				const ratio = Math.min(frame / mean, Number.isNaN(busy) ? 1 : middle / busy);
				const fit = Math.floor(ratio * this.#budget);
				this.#ceiling = this.#budget;
				this.#ceilingUntil = now + CEILING_MS;
				this.#budget = Math.max(this.#min, fit);
			} else if (this.#scale < SCALES.length - 1) this.#scale++;
			else return false;
		} else if (this.#fast >= FAST_MS) {
			if (this.#scale > 0) this.#scale--;
			else {
				const ceiling = now < this.#ceilingUntil ? CEILING * this.#ceiling : Infinity;
				const next = Math.floor(Math.min(this.#max, GROWTH * this.#budget, ceiling));
				if (next <= this.#budget || loaded < TAKEN * this.#budget) return false;
				this.#budget = next;
			}
		} else return false;
		this.#reset();
		return true;
	}
}
