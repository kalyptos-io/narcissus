// Arc v1. The leaf shares a directional palette. A page carries one block in packed
// splat order and can be evicted without retaining any references to other pages.
import type { DecodedPage, PageAttribute } from '../../format/index.ts';
export const ARC = 'guldmund.arc';
export const BOOK = 'guldmund.arcPalette';
export const ARC_ID = -1;
export const BOOK_ID = -2;
const STRIDE = 10;
const WIDTH = 8450;
const C0 = 0.28209479177387814;
const sinc = (v: number) => (v === 0 ? 1 : Math.sin(Math.PI * v) / (Math.PI * v));
const basis = Array.from({ length: 7 }, (_, radius) => {
	const side = radius * 2;
	return Float32Array.from({ length: side * side }, (_, k) => {
		const j = k % side,
			i = Math.floor(k / side);
		const gain = Math.min(1.5, (sinc(j / 24) / sinc(j / (side * 2))) ** 1.65);
		return (gain * Math.cos(((i + 0.5) * j * Math.PI) / side)) / Math.sqrt(j === 0 ? 12 : 6);
	});
});
const word = (n: number) => Math.round(Math.min(127, Math.max(-127, n))) & 255;
const intensity = (n: number) => Math.round(Math.min(255, Math.max(0, n * 255)));
function floats(bytes: Uint8Array) {
	if (
		(bytes.length - 4) % (4 * WIDTH) !== 0 ||
		bytes.length < 4 ||
		bytes.length > 4 + 16 * 4 * WIDTH ||
		new DataView(bytes.buffer, bytes.byteOffset).getUint32(0, true) !== 0x314c4150
	)
		throw Error('Invalid Arc palette');
	const palette = new Float32Array(bytes.slice(4).buffer);
	if (!palette.every(Number.isFinite)) throw Error('Nonfinite Arc palette');
	return palette;
}

export function develop(page: DecodedPage, bytes: Uint8Array, palette: Uint8Array): PageAttribute {
	const n = page.count;
	const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (
		n < 1 ||
		bytes.length < 20 + 7 * n ||
		v.getUint32(0, true) !== 0x31435241 ||
		v.getUint32(4, true) !== n
	)
		throw Error('Invalid Arc page');
	const q = v.getFloat32(8, true),
		edge = v.getFloat32(12, true),
		ratio = v.getFloat32(16, true);
	if (!(q > 0 && q < 256 && edge >= 0 && edge <= 2 && ratio > 0 && ratio <= 1))
		throw Error('Invalid Arc quantization');
	const books = floats(palette);
	const flags = bytes.subarray(20);
	const count = flags.subarray(6 * n, 7 * n);
	let nonzero = 0,
		space = 0;
	const used = new Map<number, number>();
	for (let i = 0; i < n; ++i) {
		const book = flags[i + 5 * n],
			r = (flags[i + n] >> 4) & 7;
		if (
			r > 6 ||
			((flags[i] & 3) === 3) !== (r === 0) ||
			book * WIDTH >= books.length ||
			count[i] > 144
		)
			throw Error('Invalid Arc index');
		if (!used.has(book)) used.set(book, n * STRIDE + used.size * WIDTH);
		nonzero += count[i];
		space += r * r;
	}
	if (flags.length !== 7 * n + 2 * nonzero || space >= 1 << 26) throw Error('Invalid Arc spectrum');
	const words = new Uint32Array(STRIDE * n + WIDTH * used.size + space);
	const f = new Float32Array(words.buffer);
	for (const [id, to] of used) f.set(books.subarray(id * WIDTH, (id + 1) * WIDTH), to);
	const data = new Uint8Array(words.buffer);
	const scale = Float32Array.from({ length: 144 }, (_, k) => {
		const r = Math.hypot(k % 12, Math.floor(k / 12));
		return (q * (1 + edge * r + 0.006 * r * r)) / 255;
	});
	const px = page.params,
		geom = page.geometry;
	const tmp = new Float32Array(144),
		a = new Float32Array(144),
		quat = new Float64Array(4),
		p = new Float64Array(3),
		rgb = new Float64Array(3);
	const heights = new Float32Array(n),
		normals = new Float32Array(n * 3);
	const heads = new Map<number, number>(),
		keys = new Float64Array(n),
		next = new Int32Array(n);
	const axisStride = 4096 * 4096;
	let at = 0,
		tail = STRIDE * n + WIDTH * used.size;
	for (let row = 0; row < n; ++row) {
		const base = STRIDE * row;
		const flag = flags[row],
			axis = flag & 3,
			mask = flags[row + n];
		const r = (mask >> 4) & 7,
			side = 2 * r;
		const block = used.get(flags[row + 5 * n])!;
		words[base] =
			flag | (flags[row + 2 * n] << 8) | (flags[row + 3 * n] << 16) | (flags[row + 4 * n] << 24);
		if (axis === 3) {
			at += count[row];
			continue;
		}
		const x = geom[row * 4],
			y = geom[row * 4 + 1],
			rot = geom[row * 4 + 2],
			colour = page.colour[row * 3];
		p[0] = px[0] + (x & 65535) * px[3] - f[block];
		p[1] = px[1] + (x >>> 16) * px[4] - f[block + 1];
		p[2] = px[2] + (y & 65535) * px[5];
		const large = y >>> 24;
		let length = 0;
		for (let k = 0; k < 3; ++k) {
			const z = (((rot >>> (k * 8)) & 255) / 255 - 0.5) * Math.SQRT2;
			length += z * z;
			quat[k + (k >= large ? 1 : 0)] = z;
			const c = ((colour >>> (8 * k)) & 255) / 255;
			rgb[k] = 0.5 + C0 * (px[k + 12] + (px[k + 15] - px[k + 12]) * c);
		}
		quat[large] = Math.sqrt(Math.max(0, 1 - length));
		const [w, b, c, d] = quat;
		const nx = 2 * (b * d + w * c),
			ny = 2 * (c * d - w * b),
			nz = 1 - 2 * (b * b + c * c);
		words[base + 1] = word(nx * 127) | (word(ny * 127) << 8) | (word(nz * 127) << 16);
		if ((flag & 4) === 0) {
			const i = (axis + 1) % 3,
				j = (axis + 2) % 3;
			const off = (mask << 28) >> 28,
				dy = (off + 2) >> 2;
			const u = Math.floor(p[i] / 0.3) + off - 4 * dy,
				vv = Math.floor(p[j] / 0.3) + dy;
			const du = p[i] - (u + 0.5) * 0.3,
				dv = p[j] - (vv + 0.5) * 0.3;
			words[base + 2] = (Math.round(du * 32767) & 65535) | (Math.round(dv * 32767) << 16);
			const normal = [nx, ny, nz];
			const sign = normal[axis] < 0 !== Boolean(flag & 8) ? -1 : 1;
			const nu = normal[i] * sign,
				nv = normal[j] * sign,
				nh = normal[axis] * sign;
			normals[row * 3] = nu;
			normals[row * 3 + 1] = nv;
			normals[row * 3 + 2] = nh;
			heights[row] = p[axis] + ((nu * du + nv * dv) * Math.sign(nh)) / Math.max(0.32, Math.abs(nh));
			const key = axis * axisStride + (u + 2048) * 4096 + vv + 2048;
			keys[row] = key;
			next[row] = heads.get(key) ?? -1;
			heads.set(key, row);
		}
		const grey = 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2];
		const dc = (grey + 0.25) * 0.75;
		words[base + 3] =
			intensity(dc) |
			(word((rgb[0] - grey) * 300) << 8) |
			(word((rgb[1] - grey) * 300) << 16) |
			(word((rgb[2] - grey) * 300) << 24);
		words[base + 4] = block + 2 - base;
		words[base + 5] = (tail - base) | (r << 26);
		const t = basis[r];
		a.fill(0);
		for (let k = 0; k < count[row]; ++k, ++at) {
			const freq = flags[7 * n + at];
			if (freq >= 144) throw Error('Invalid Arc frequency');
			const val = (flags[7 * n + nonzero + at] << 24) >> 24;
			const extra = Math.max(0, Math.abs(val) - 64);
			a[freq] =
				(val + 0.08 * extra * extra * Math.sign(val)) * scale[freq] * (mask & 128 ? ratio : 1);
		}
		for (let y = 0; y < side; y++)
			for (let x = 0; x < side; x++) {
				let total = 0;
				for (let j = 0; j < side; j++) total += a[y * 12 + j] * t[x * side + j];
				tmp[y * side + x] = total;
			}
		for (let y = 0; y < side; y++)
			for (let x = 0; x < side; x++) {
				let total = dc;
				for (let j = 0; j < side; j++) total += tmp[j * side + x] * t[y * side + j];
				data[4 * tail + y * side + x] = intensity(total);
			}
		tail += r * r;
	}
	// Only join mutually coplanar sheets. An absent neighbour clamps to the local texture.
	for (let i = 0; i < n; i++) {
		if (keys[i] === 0) continue;
		const a = normals[3 * i],
			b = normals[3 * i + 1],
			c = normals[3 * i + 2];
		for (let k = 0; k < 9; k++) {
			if (k === 4) continue;
			const dx = (k % 3) - 1,
				dy = Math.floor(k / 3) - 1,
				u = 0.3 * dx,
				v = 0.3 * dy;
			const wanted = (-(a * u + b * v) * Math.sign(c)) / Math.max(0.32, Math.abs(c));
			let j = heads.get(keys[i] + 4096 * dx + dy) ?? -1,
				best = 0,
				gap = 0.82;
			for (let m = 0; m < 128 && j >= 0; m++, j = next[j]) {
				const h = heights[j] - heights[i];
				const x = normals[3 * j],
					y = normals[3 * j + 1],
					z = normals[3 * j + 2];
				const agree = x * a + y * b + z * c;
				if (
					agree < 0.72 ||
					Math.abs(h * c + u * a + v * b) > 0.16 ||
					Math.abs(h * z + u * x + v * y) > 0.16 ||
					Math.abs(j - i) > 32767
				)
					continue;
				const cost = Math.abs(h - wanted) + 0.25 * (1 - agree);
				if (cost < gap) {
					best = j - i;
					gap = cost;
				}
			}
			const lane = k > 4 ? k - 1 : k;
			words[i * STRIDE + 6 + (lane >> 1)] |= (best & 65535) << ((lane & 1) * 16);
		}
	}
	return { stream: ARC_ID, words, descriptor: 0 };
}
