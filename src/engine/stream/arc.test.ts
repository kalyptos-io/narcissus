import { describe, it, expect } from 'vitest';
import { encodePage } from '../../format/encode.ts';
import { decodePage } from '../../format/index.ts';
import { ARC_ID, develop } from './arc.ts';

function example() {
	const { payload } = encodePage(
		{
			count: 2,
			sh: null,
			position: Float64Array.of(1, 1, 1, 1.3, 1, 1),
			rotation: Float32Array.of(1, 0, 0, 0, 1, 0, 0, 0),
			scale: new Float32Array(6).fill(-3),
			alpha: Float32Array.of(0.9, 0.6),
			dc: new Float32Array(6)
		},
		{ g: 0, i: 0, j: 0 }
	);
	const palette = new Uint8Array(4 + 8450 * 4);
	palette.set([80, 65, 76, 49]);
	const arc = new Uint8Array(20 + 14 + 2);
	arc.set([65, 82, 67, 49, 2]);
	new Float32Array(arc.buffer, 8, 3).set([8.57, 0.147, 0.296]);
	arc.set([2, 2, 16, 16], 20);
	arc.set([1, 0, 1, 22], 32);
	return { page: decodePage(payload, null), arc, palette };
}
describe('Arc detail', () => {
	it('decodes an odd cosine into a gradient and links neighbouring sheets in pack order', () => {
		const { page, arc, palette } = example();
		const result = develop(page, arc, palette);
		expect(result.stream).toBe(ARC_ID);
		const texture = result.words[5] & 0x3ffffff;
		expect(result.words[texture] & 255).toBeGreaterThan((result.words[texture] >> 8) & 255);
		expect(result.words[8] & 65535).toBe(1);
		expect(result.words[17] >>> 16).toBe(65535);
	});
	it('rejects a stale page, invalid chart size, corrupted palette and truncated spectrum', () => {
		const { page, arc, palette } = example();
		expect(() => develop({ ...page, count: 3 }, arc, palette)).toThrow();
		expect(() => develop(page, arc.slice(0, -1), palette)).toThrow();
		expect(() => develop(page, arc, palette.slice(1))).toThrow();
		arc[22] = 112;
		expect(() => develop(page, arc, palette)).toThrow();
	});
});
