// the engine: world, planner, stream, pool and renderer behind one small api

import { CLUSTER, GEOMETRY_WORDS, directory, parseWorld, type World } from '../format/index.ts';
import { PROJECTED_WORDS, slots } from './gpu/layout.ts';
import { requestGpu, type Gpu } from './gpu/device.ts';
import { Pool } from './gpu/pool.ts';
import type { Found } from './gpu/pick.ts';
import { Renderer, type HeightsRequest } from './gpu/renderer.ts';
import { Layers, readLayer, type Layer, type LayerOptions } from './layer.ts';
import { createMask, type Mask, type MaskOptions } from './mask.ts';
import { Graphics, type Line, type LineStyle, type Marker, type MarkerStyle } from './overlay.ts';
import { planes } from './math/frustum.ts';
import {
	DEG,
	invert,
	multiply,
	perspective,
	transform,
	view as viewMatrix,
	type Mat4
} from './math/mat4.ts';
import { Planner, type Plan, type View } from './plan/cut.ts';
import { FADE_CAP, Fader } from './plan/draw.ts';
import type { Fetch } from '../ports.ts';
import type { Frame, Host, Plugin } from './plugin.ts';
import { percentile, pixelRatio, Quality } from './quality.ts';
import { Feed } from './stream/feed.ts';
import { http } from '../adapters/http.ts';
import { Loader, Workers } from './stream/loader.ts';
import { Objects } from './stream/objects.ts';
import type { Camera, Clip, Drawn, Point, Progress, Settings, Stats } from './types.ts';
import { Tree } from './world/tree.ts';

export interface EngineOptions {
	settings: Settings;
	/** display rgb 0..1 behind the splats */
	sky: readonly [number, number, number];
	cache?: 'opfs' | 'memory' | 'none';
	/**
	 * where the bytes come from: http, the generated world of the benches, or the page's own Fetch,
	 * which runs on the main thread
	 */
	source?: 'http' | 'synthetic' | Fetch;
	/** no animation loop: frames come only from step(), for benches */
	manual?: boolean;
}

export interface Hit {
	/** where the pixel's ray meets the splat's depth, world coordinates */
	point: Point;
	/** unit; the splat's thinnest axis, toward the camera */
	normal: [number, number, number];
	/** null for the world */
	layer: Layer | null;
	/** the splat's object as the host's .ids gives it, 0 for none */
	object: number;
	/** what the shade hooks, or the sample hook at the pixel, gave the splat; 0 by default */
	token: number;
	/** the splat: its unit's pack path as its .idx names it, its page's blob offset there and its row; null for a layer's */
	row: { pack: string; blob: number; row: number } | null;
}

export interface StepReport {
	/** main-thread ms of the frame */
	cpuMs: number;
	/** 0 without timestamps */
	gpuMs: number;
	passes: Record<string, number>;
}

export interface Engine {
	/**
	 * objects maps a unit's pack path, as its .idx names it, to the url of its .ids, the object ids
	 * of its splats; a unit it leaves out has object 0 everywhere. a new release keeps them
	 */
	open(worldUrl: string, options?: { objects?: Readonly<Record<string, string>> }): Promise<World>;
	/**
	 * a layer from a pack, its bytes or its url read through the engine's source, placed as options
	 * say; it stays through open(). a field out of range throws a RangeError naming it
	 */
	addLayer(options: LayerOptions): Promise<Layer>;
	addMask(mask: MaskOptions): Mask;
	/**
	 * from the next frame draws, picks and measures only what lies within every plane of the clip, and
	 * of every other, of the world and of layers; returns its remover. a plane that is not finite or
	 * has no normal throws a RangeError
	 */
	addClip(clip: Clip): () => void;
	/** a polyline in world coordinates over the splats; one point draws a dot */
	addLine(points: readonly Point[], style?: LineStyle): Line;
	addMarker(point: Point, style?: MarkerStyle): Marker;
	/** canvas css pixel of a world point under the camera set last, null behind it */
	toScreen(point: Point): [number, number] | null;
	/** jump: the camera got there at once, so it brings no motion to predict from */
	setCamera(camera: Camera, options?: { jump?: boolean }): void;
	configure(settings: Partial<Settings>): void;
	/** canvas size in css pixels and the device pixel ratio to render at */
	resize(width: number, height: number, ratio: number): void;
	/**
	 * the surface under canvas css pixel (x, y), or null over nothing: where the splats the last
	 * frame drew there, blended front to back, first cover half the pixel, met on that splat's
	 * plane; it renders no frame of its own
	 */
	pick(x: number, y: number): Promise<Hit | null>;
	/**
	 * pick() of each canvas css pixel, answered together against one frame in one pass; one that
	 * found more splats under its pixels than the pass kept is answered by the next frame instead
	 */
	pickMany(points: readonly (readonly [number, number])[]): Promise<(Hit | null)[]>;
	ground(e: number, n: number): number | undefined;
	/** ground(e, n) once every .idx over (e, n) is read */
	groundAt(e: number, n: number): Promise<number | undefined>;
	/**
	 * tops, as world heights, of the solid splats the next frame draws over cells x cells of 1 m from the
	 * south-west corner (west, south), rows south to north, NaN where none; null if no frame comes
	 */
	heights(west: number, south: number, cells: number): Promise<Float32Array | null>;
	/** the next frame as an image, as canvas.toBlob gives it for type and quality */
	capture(options?: ImageEncodeOptions): Promise<Blob>;
	stats(): Stats;
	/** resolves once nothing loads and the cut is drawn without fades */
	idle(): Promise<void>;
	use(plugin: Plugin): () => void;
	/**
	 * a device loss the engine could not recover from, with its reason; the engine is then dead. it
	 * recovers from others by itself, on a new device at the same camera, its world streaming again
	 */
	onLost(fn: (reason: string) => void): () => void;
	/** fn(progress) each time the planned or missing splats, or whether pages load, change */
	onProgress(fn: (progress: Progress) => void): () => void;
	/** fn(now) starts each frame the loop draws, so a camera it sets shows in that frame */
	onFrame(fn: (now: number) => void): () => void;
	/** the camera may soon move: after a rest, frames run a moment so the gpu is up to speed by then */
	warm(): void;
	requestFrame(): void;
	/** one frame now, resolved when the gpu finished it */
	step(): Promise<StepReport>;
	destroy(): void;
}

/** thrown by createEngine when the browser offers no webgpu */
export class NoWebGpu extends Error {
	constructor() {
		super('This viewer needs WebGPU. Update to the latest Chrome, Edge, Safari or Firefox.');
		this.name = 'NoWebGpu';
	}
}

export async function createEngine(
	canvas: HTMLCanvasElement,
	options: EngineOptions
): Promise<Engine> {
	const gpu = await requestGpu();
	if (!gpu) throw new NoWebGpu();
	const context = canvas.getContext('webgpu');
	if (!context) {
		gpu.device.destroy();
		throw new NoWebGpu();
	}
	// only benches draw the synthetic world, so its generator stays out of the viewer's bundle
	const { source = 'http' } = options;
	let fetch: Fetch = http;
	let spawn: (() => Worker) | undefined;
	if (source === 'synthetic') {
		const [{ synthetic }, { default: SyntheticWorker }] = await Promise.all([
			import('./stream/synthetic.ts'),
			import('./stream/synthetic-worker.ts?worker&inline')
		]);
		fetch = synthetic();
		spawn = () => new SyntheticWorker();
	} else if (source !== 'http') fetch = source;
	return new GpuEngine(canvas, gpu, context, options, fetch, spawn);
}

const NEAR = 0.2;
/** bytes of queued pages one frame may upload */
const UPLOAD_BYTES = 24 * 1024 * 1024;
/** splats the pool holds, per splat of budget: the plan's room, then pages held for fades */
const POOL_SHARE = 2.25 + FADE_CAP;
/** splats one frame may project, per splat of budget: the plan's on screen, then pages fading out */
const FRAME_SHARE = 1 + FADE_CAP;
/** metres: the floating origin's grid, and how far the camera may stray from it */
const GRID = 1024;
const REBASE = 2048;
/** ms between plans while pages load and nothing else changes */
const REPLAN_MS = 100;
/** frames the gpu may still be working on; chrome itself queues any number, latency growing without bound */
const IN_FLIGHT = 2;
/** ms the planner looks ahead along the camera's velocity */
const AHEAD_MS = 300;
/** ms the camera velocity averages over */
const VELOCITY_MS = 100;
/** ms between frames, or camera moves, that still make one run */
const GAP_MS = 250;
/** ms the camera rests before the full render scale returns */
const STILL_MS = 300;
/** ms without frames after which the gpu has clocked down, its next frames many times slower */
const COLD_MS = 1000;
/** ms of frames that clock it back up */
const WARM_MS = 400;
/** ms before a failed reopen tries again */
const REOPEN_MS = 5000;
/** animated frames the timing medians cover */
const SAMPLES = 60;
/** device losses within LOSS_MS of each other that end the engine */
const LOSSES = 3;
const LOSS_MS = 60_000;
/** ms before each try at a new device after a loss */
const RETRY_MS = [0, 500, 1000, 2000, 4000, 8000];
const DESTROYED = 'The viewer was closed.';
const NO_ROOM = 'The layers hold more splats than this device can.';
const SUPERSEDED = 'Another world was opened.';
const NO_IMAGE = 'The browser could not encode the frame.';

/** pool and frame capacities in splats for a budget, every binding within the device limits */
export function capacities(
	budget: number,
	limits: Pick<GPUSupportedLimits, 'maxStorageBufferBindingSize' | 'maxBufferSize'>
): { pool: number; frame: number } {
	const most = Math.min(limits.maxStorageBufferBindingSize, limits.maxBufferSize);
	const fit = (share: number, bytes: number) => {
		const wanted = Math.ceil((budget * share) / CLUSTER) * CLUSTER;
		return Math.min(wanted, Math.floor(most / bytes / CLUSTER) * CLUSTER);
	};
	// the widest binding of each: pool geometry, projected splats
	return {
		pool: fit(POOL_SHARE, GEOMETRY_WORDS * 4),
		frame: fit(FRAME_SHARE, PROJECTED_WORDS * 4)
	};
}

/** the most budget one frame can project within limits */
function mostBudget(
	limits: Pick<GPUSupportedLimits, 'maxStorageBufferBindingSize' | 'maxBufferSize'>
): number {
	return Math.floor(capacities(Infinity, limits).frame / FRAME_SHARE);
}

/** pool splats for budget, the reserved beside it and extra to pin, within one buffer; null when the extra cannot fit */
export function poolRoom(
	budget: number,
	reserved: number,
	extra: number,
	limits: Pick<GPUSupportedLimits, 'maxStorageBufferBindingSize' | 'maxBufferSize'>
): number | null {
	const most = capacities(Infinity, limits).pool;
	const room = capacities(budget, limits).pool + reserved + extra;
	if (extra > 0 && room > most) return null;
	return Math.min(room, most);
}

/** origin while position stays within REBASE of it, else the GRID point nearest position */
function rebase(origin: Point, position: Point): Point {
	const [e, n, h] = position;
	if (Math.hypot(e - origin[0], n - origin[1], h - origin[2]) <= REBASE) return origin;
	const snap = (x: number) => Math.round(x / GRID) * GRID;
	return [snap(e), snap(n), snap(h)];
}

/**
 * the world point at view depth under target pixel (x, y) from the top-left, for a frame's proj
 * and view in the floating-origin frame at origin
 */
export function unproject(
	pixel: readonly [number, number],
	size: readonly [number, number],
	depth: number,
	proj: Mat4,
	view: Mat4,
	origin: Point
): [number, number, number] {
	const x = (2 * pixel[0]) / size[0] - 1;
	const y = 1 - (2 * pixel[1]) / size[1];
	const inView: Point = [(depth * x) / proj[0], (depth * y) / proj[5], -depth];
	const [e, n, h] = transform(invert(new Float64Array(16), view)!, inView);
	return [e + origin[0], n + origin[1], h + origin[2]];
}

function relative(c: Camera, origin: Point): Point {
	return [c.e - origin[0], c.n - origin[1], c.h - origin[2]];
}

function push(samples: number[], value: number): void {
	samples.push(value);
	if (samples.length > SAMPLES) samples.shift();
}

interface Picking {
	/** canvas css pixels */
	points: readonly (readonly [number, number])[];
	resolve: (hits: (Hit | null)[]) => void;
}

interface Capturing extends ImageEncodeOptions {
	resolve: (blob: Blob) => void;
	reject: (reason: Error) => void;
}

interface Measuring {
	west: number;
	south: number;
	cells: number;
	resolve: (tops: Float32Array | null) => void;
}

class GpuEngine implements Engine {
	#canvas: HTMLCanvasElement;
	#gpu: Gpu;
	#options: EngineOptions;
	#fetch: Fetch;
	#spawn: (() => Worker) | undefined;
	#settings: Settings;
	#quality: Quality;
	#pool: Pool;
	#renderer: Renderer;
	/** splats one frame may project */
	#frameCapacity: number;
	#planner = new Planner();
	#fader = new Fader();
	#has = (id: number) => this.#pool.has(id);

	#url: string | null = null;
	/** the open world's world.json as read */
	#manifest = '';
	#objects: Readonly<Record<string, string>> = {};
	#tree: Tree | null = null;
	/** pool slots of the open world's coarsest pages, which every plan keeps whatever the view */
	#roots = 0;
	/** made at the first open, kept across worlds with their caches */
	#workers: Workers | null = null;
	#loader: Loader | null = null;
	#feed: Feed | null = null;
	#opening = 0;
	#reopening = false;

	#layers: Layers;
	/** a layer changed since the last frame */
	#layered = false;
	/** the layers' splats in view and pinned as the last plan took them from its budget and pool */
	#planLayers = { inView: 0, pinned: 0 };
	/** the pool draws anew though the cut stays: layers or masks changed */
	#redraw = false;
	#graphics = new Graphics(() => this.requestFrame());

	#camera: Camera = { e: 0, n: 0, h: 0, yaw: 0, pitch: 0, fov: 45 };
	#cameraAt = -Infinity;
	/** metres per ms, smoothed */
	#velocity = [0, 0, 0];
	#origin: Point = [0, 0, 0];
	#view = new Float64Array(16);
	#proj = new Float64Array(16);
	#ahead = new Float64Array(16);
	#viewProj = new Float64Array(16);
	#planes = new Float32Array(24);
	/** canvas css size and the device pixel ratio */
	#css: [number, number, number];
	/** render target pixels */
	#target: [number, number];

	#raf = 0;
	#inFlight = 0;
	/** a frame was asked for while IN_FLIGHT were queued */
	#behind = false;
	#plan: Plan | null = null;
	#plannedAt = -Infinity;
	#moved = true;
	#dirty = true;
	/** the last plan looked ahead of a moving camera; the first frame it rests plans again */
	#heading = false;
	#arrived = false;
	#fading = false;
	#drawn: Drawn[] = [];
	/** #drawn's page ids */
	#drawnIds = new Set<number>();
	#lastFrame = -Infinity;
	#warmUntil = -Infinity;
	#movedAt = -Infinity;
	#frameMs: number[] = [];
	#cpuMs: number[] = [];

	#picks: Picking[] = [];
	/** the last frame submitted; null while the gpu holds none to pick in */
	#rendered: Frame | null = null;
	#measures: Measuring[] = [];
	#captures: Capturing[] = [];
	#idlers: (() => void)[] = [];
	#lostListeners = new Set<(reason: string) => void>();
	#frameListeners = new Set<(now: number) => void>();
	#progressListeners = new Set<(progress: Progress) => void>();
	#progress: Progress = { planned: 0, missing: 0, loading: false };
	/** frame listeners run; a camera they set needs no frame of its own */
	#starting = false;
	#destroyed = false;
	#lost = false;
	/** between a device loss and the engine on a new device */
	#recovering = false;
	/** resolves once the device is lost */
	#gone!: Promise<void>;
	/** counts rebuilds, so a frame of the buffers before settles nothing */
	#epoch = 0;
	/** performance.now() of the recent device losses */
	#losses: number[] = [];

	constructor(
		canvas: HTMLCanvasElement,
		gpu: Gpu,
		context: GPUCanvasContext,
		options: EngineOptions,
		fetch: Fetch,
		spawn: (() => Worker) | undefined
	) {
		this.#canvas = canvas;
		this.#gpu = gpu;
		this.#options = options;
		this.#fetch = fetch;
		this.#spawn = spawn;
		this.#settings = { ...options.settings };
		this.#quality = this.#control();
		this.#css = [canvas.width, canvas.height, 1];
		this.#target = [Math.max(1, canvas.width), Math.max(1, canvas.height)];
		const { pool, frame } = capacities(this.#budget, gpu.device.limits);
		this.#pool = new Pool(gpu.device, pool);
		const keep = (id: number) => this.#feed?.protects(id) ?? false;
		this.#layers = new Layers(
			this.#pool,
			keep,
			() => this.#changeLayers(),
			(pinned) => this.#rebudget(pinned)
		);
		this.#renderer = new Renderer(gpu, context, this.#pool, frame);
		this.#frameCapacity = frame;
		this.#watch(gpu);
	}

	async open(
		worldUrl: string,
		{ objects = {} }: { objects?: Readonly<Record<string, string>> } = {}
	): Promise<World> {
		if (this.#destroyed) throw new Error(DESTROYED);
		const ticket = ++this.#opening;
		const check = () => {
			if (this.#destroyed) throw new Error(DESTROYED);
			if (ticket !== this.#opening) throw new Error(SUPERSEDED);
		};
		const { cache = 'opfs', source = 'http' } = this.#options;
		// a worker resolves a relative url against its own script, not the page
		if (source === 'http') {
			worldUrl = new URL(worldUrl, document.baseURI).href;
			objects = Object.fromEntries(
				Object.entries(objects).map(([pack, url]) => [pack, new URL(url, document.baseURI).href])
			);
		}
		// before the fetch, so the workers start while world.json comes
		this.#workers ??= new Workers({
			workers: Math.min(6, Math.max(2, navigator.hardwareConcurrency - 2)),
			cache,
			page: typeof source === 'function' ? source : undefined,
			spawn: this.#spawn
		});
		const manifest = new TextDecoder().decode(await this.#fetch(worldUrl, null));
		const world = parseWorld(JSON.parse(manifest));
		check();
		const loader = new Loader(this.#workers, directory(worldUrl));
		const tree = new Tree(world);
		const roots = await Promise.all(world.roots.map((root) => loader.idx(root.idx)));
		check();
		roots.forEach((idx, k) => tree.add(idx, world.roots[k].idx));

		this.#feed?.destroy();
		this.#feed = null;
		this.#url = worldUrl;
		this.#manifest = manifest;
		this.#objects = objects;
		// restream below resolves the hooks' streams in this world
		this.#pool.attributes.open(world.attributes);
		this.#tree = tree;
		this.#roots = tree.roots.reduce((sum, page) => sum + slots(page.row.count), 0);
		this.#loader = loader;
		this.#plan = null;
		this.#planner = new Planner();
		this.#fader = new Fader();
		// page ids restart with the tree, so the old world's pages must leave the pool
		this.#pool.clear();
		this.#renderer.restream();
		this.#feed = this.#feedFor(tree, loader);
		this.#rebudget();
		return world;
	}

	async addLayer(options: LayerOptions): Promise<Layer> {
		if (this.#destroyed) throw new Error(DESTROYED);
		const pages = await readLayer(options, this.#fetch);
		if (this.#destroyed) throw new Error(DESTROYED);
		const layer = this.#layers.add(pages, options);
		if (!layer) throw new Error(NO_ROOM);
		return layer;
	}

	addMask(options: MaskOptions): Mask {
		if (this.#destroyed) throw new Error(DESTROYED);
		const remask = () => {
			if (this.#destroyed) return;
			this.#redraw = true;
			this.requestFrame();
		};
		return createMask(this.#pool, options, this.#layers, remask);
	}

	addClip(clip: Clip): () => void {
		if (this.#destroyed) throw new Error(DESTROYED);
		const clips = this.#pool.clips;
		const id = clips.add(clip.planes);
		this.requestFrame();
		return () => {
			clips.delete(id);
			this.requestFrame();
		};
	}

	addLine(points: readonly Point[], style?: LineStyle): Line {
		return this.#graphics.line(points, style);
	}

	addMarker(point: Point, style?: MarkerStyle): Marker {
		return this.#graphics.marker(point, style);
	}

	toScreen([e, n, h]: Point): [number, number] | null {
		const c = this.#camera;
		const [width, height] = this.#css;
		const o = this.#origin;
		const view = viewMatrix(new Float64Array(16), relative(c, o), c.yaw * DEG, c.pitch * DEG);
		const proj = perspective(
			new Float64Array(16),
			c.fov * DEG,
			width / Math.max(1, height),
			NEAR,
			this.#settings.viewDistance
		);
		const m = multiply(new Float64Array(16), proj, view);
		const [x, y, , w] = transform(m, [e - o[0], n - o[1], h - o[2]]);
		if (w <= 0) return null;
		return [((x / w) * 0.5 + 0.5) * width, (0.5 - (y / w) * 0.5) * height];
	}

	setCamera(camera: Camera, { jump = false }: { jump?: boolean } = {}): void {
		if (this.#destroyed) return;
		const now = performance.now();
		const dt = now - this.#cameraAt;
		const last = this.#camera;
		const v = this.#velocity;
		if (jump || dt > GAP_MS) v.fill(0);
		else if (dt > 0) {
			const a = 1 - Math.exp(-dt / VELOCITY_MS);
			v[0] += a * ((camera.e - last.e) / dt - v[0]);
			v[1] += a * ((camera.n - last.n) / dt - v[1]);
			v[2] += a * ((camera.h - last.h) / dt - v[2]);
		}
		this.#cameraAt = now;
		this.#camera = { ...camera };
		this.#moved = true;
		if (!this.#starting) this.requestFrame();
	}

	configure(settings: Partial<Settings>): void {
		if (this.#destroyed) return;
		const { budget, budgetRange, targetFps } = this.#settings;
		this.#settings = { ...this.#settings, ...settings };
		const next = this.#settings;
		const same = (a?: readonly number[], b?: readonly number[]) => a?.join() === b?.join();
		// settings handed over unchanged keep the adapted budget
		if (
			next.budget !== budget ||
			!same(next.budgetRange, budgetRange) ||
			next.targetFps !== targetFps
		) {
			this.#quality = this.#control();
			this.#fit();
		}
		this.#rebudget();
	}

	resize(width: number, height: number, ratio: number): void {
		if (this.#destroyed) return;
		this.#css = [width, height, ratio];
		this.#fit();
	}

	pick(x: number, y: number): Promise<Hit | null> {
		return this.pickMany([[x, y]]).then(([hit]) => hit);
	}

	pickMany(points: readonly (readonly [number, number])[]): Promise<(Hit | null)[]> {
		if (this.#dead || !points.length) return Promise.resolve(points.map(() => null));
		return new Promise((resolve) => {
			this.#picks.push({ points, resolve });
			if (this.#rendered) this.#answer();
			else this.requestFrame();
		});
	}

	ground(e: number, n: number): number | undefined {
		return this.#tree?.ground(e, n);
	}

	async groundAt(e: number, n: number): Promise<number | undefined> {
		const tree = this.#tree;
		const loader = this.#loader;
		if (!tree || !loader) return undefined;
		await tree.load(e, n, (path) => loader.idx(path));
		this.#arrived = true;
		this.requestFrame();
		return tree.ground(e, n);
	}

	heights(west: number, south: number, cells: number): Promise<Float32Array | null> {
		if (this.#dead) return Promise.resolve(null);
		return new Promise((resolve) => {
			this.#measures.push({ west, south, cells, resolve });
			this.requestFrame();
		});
	}

	capture({ type, quality }: ImageEncodeOptions = {}): Promise<Blob> {
		if (this.#dead) return Promise.reject(new Error(DESTROYED));
		return new Promise((resolve, reject) => {
			this.#captures.push({ type, quality, resolve, reject });
			this.requestFrame();
		});
	}

	stats(): Stats {
		const pool = this.#pool;
		const feed = this.#feed;
		const gpu = this.#renderer.stats();
		return {
			frameMs: percentile(this.#frameMs, 0.5),
			cpuMs: percentile(this.#cpuMs, 0.5),
			gpuMs: gpu.gpuMs,
			passes: gpu.passes,
			drawn: gpu.drawn,
			unsampled: gpu.unsampled,
			coverageOver: gpu.coverageOver,
			...this.#progressNow(),
			pages: {
				resident: Array.from(pool.ids()).length,
				drawn: this.#drawn.length,
				loading: feed?.loading ?? 0,
				queued: feed?.queued ?? 0
			},
			memory: { pool: pool.bytes, buffers: gpu.bytes },
			capacity: pool.capacity,
			budget: this.#budget,
			scale: this.#quality.scale
		};
	}

	idle(): Promise<void> {
		if (this.#dead) return Promise.resolve();
		return new Promise((resolve) => {
			this.#idlers.push(resolve);
			this.requestFrame();
		});
	}

	use(plugin: Plugin): () => void {
		if (this.#destroyed) return () => {};
		const host: Host = {
			shade: (hook) => this.#install(this.#renderer.shade(hook)),
			post: (pass) => this.#install(this.#renderer.post(pass)),
			table: (words) => {
				const table = this.#pool.tables.create(words);
				return {
					id: table.id,
					write: (at, values) => {
						table.write(at, values);
						this.requestFrame();
					},
					destroy: () => table.destroy()
				};
			}
		};
		const uninstall = plugin(host);
		return () => {
			if (!this.#destroyed) uninstall();
		};
	}

	warm(): void {
		const now = performance.now();
		if (now - this.#lastFrame < COLD_MS) return;
		this.#warmUntil = now + WARM_MS;
		this.requestFrame();
	}

	onFrame(fn: (now: number) => void): () => void {
		this.#frameListeners.add(fn);
		return () => this.#frameListeners.delete(fn);
	}

	onProgress(fn: (progress: Progress) => void): () => void {
		this.#progressListeners.add(fn);
		return () => this.#progressListeners.delete(fn);
	}

	onLost(fn: (reason: string) => void): () => void {
		this.#lostListeners.add(fn);
		return () => this.#lostListeners.delete(fn);
	}

	requestFrame(): void {
		if (this.#dead || this.#recovering || this.#options.manual || this.#raf) return;
		this.#raf = requestAnimationFrame(this.#tick);
	}

	async step(): Promise<StepReport> {
		if (this.#dead) return { cpuMs: 0, gpuMs: 0, passes: {} };
		const { done, cpuMs } = this.#frame(false);
		await done;
		const { gpuMs, passes } = this.#renderer.stats();
		return { cpuMs, gpuMs, passes };
	}

	destroy(): void {
		if (this.#destroyed) return;
		this.#destroyed = true;
		cancelAnimationFrame(this.#raf);
		this.#feed?.destroy();
		this.#workers?.destroy();
		this.#renderer.destroy();
		this.#pool.destroy();
		this.#layers.clear();
		this.#close(DESTROYED);
		this.#gpu.device.destroy();
	}

	/** no frame comes again: destroyed, or its device lost */
	get #dead(): boolean {
		return this.#destroyed || this.#lost;
	}

	/** settles every request still waiting for a frame */
	#close(reason: string): void {
		for (const { points, resolve } of this.#picks.splice(0)) resolve(points.map(() => null));
		for (const { resolve } of this.#measures.splice(0)) resolve(null);
		for (const { reject } of this.#captures.splice(0)) reject(new Error(reason));
		for (const resolve of this.#idlers.splice(0)) resolve();
	}

	get #budget(): number {
		return this.#quality.budget;
	}

	/** pool slots beside the budget's share: the layers' pinned pages and the world's roots */
	get #reserved(): number {
		return this.#layers.pinned + this.#roots;
	}

	/** the frame rate controller for the settings, its budgets within what one frame can project here */
	#control(): Quality {
		const { budget, budgetRange = [budget, budget], targetFps } = this.#settings;
		const most = mostBudget(this.#gpu.device.limits);
		const fit = (splats: number) => Math.max(1, Math.min(splats, most));
		return new Quality(fit(budget), [fit(budgetRange[0]), fit(budgetRange[1])], targetFps);
	}

	/** a loss of gpu's device while the engine draws on it starts a recovery */
	#watch(gpu: Gpu): void {
		this.#gone = gpu.device.lost.then((info) => {
			if (this.#destroyed || gpu !== this.#gpu) return;
			void this.#recover(info.message || info.reason);
		});
	}

	/**
	 * the engine on a new device as it stood, its budget capped at the one lost, halved when the
	 * last loss was recent; LOSSES within LOSS_MS, or no device after the retries, end it
	 */
	async #recover(reason: string): Promise<void> {
		if (this.#recovering) return;
		this.#recovering = true;
		cancelAnimationFrame(this.#raf);
		this.#raf = 0;
		// picks wait for a frame of the new device
		this.#rendered = null;
		const now = performance.now();
		const recent = this.#losses.filter((at) => now - at < LOSS_MS);
		this.#losses = [...recent, now];
		if (this.#losses.length >= LOSSES) return this.#lose(reason);
		this.#quality.cap(recent.length ? this.#budget / 2 : this.#budget);
		// chrome gives a site no adapter after its second loss until a reload or a while later
		for (const wait of RETRY_MS) {
			await new Promise((resolve) => setTimeout(resolve, wait));
			if (this.#destroyed) return;
			const gpu = await requestGpu().catch(() => null);
			if (this.#destroyed) return gpu?.device.destroy();
			if (!gpu) continue;
			if (this.#rebuild(gpu)) return;
			gpu.device.destroy();
			break;
		}
		this.#lose(reason);
	}

	/** no frame comes again */
	#lose(reason: string): void {
		this.#recovering = false;
		this.#lost = true;
		this.#close(reason);
		for (const fn of this.#lostListeners) fn(reason);
	}

	/**
	 * every gpu object again on gpu, the world's pages to stream again and the layers', masks',
	 * clips' and plugins' as they stood; false when the layers do not fit its limits
	 */
	#rebuild(gpu: Gpu): boolean {
		const limits = gpu.device.limits;
		this.#quality.cap(mostBudget(limits));
		const room = poolRoom(this.#budget, this.#reserved, 0, limits) ?? 0;
		if (room < this.#layers.pinned) return false;
		const { frame } = capacities(this.#budget, limits);
		if (gpu !== this.#gpu) {
			this.#gpu = gpu;
			this.#watch(gpu);
		}
		this.#feed?.destroy();
		this.#pool.restore(gpu.device, room);
		this.#renderer.restore(gpu, frame);
		this.#frameCapacity = frame;
		this.#epoch++;
		this.#inFlight = 0;
		this.#behind = false;
		this.#rendered = null;
		this.#plan = null;
		this.#planner = new Planner();
		this.#fader = new Fader();
		this.#drawn = [];
		this.#drawnIds = new Set();
		const tree = this.#tree;
		const loader = this.#loader;
		this.#feed = tree && loader ? this.#feedFor(tree, loader) : null;
		this.#graphics.reshape();
		this.#dirty = this.#redraw = this.#layered = true;
		this.#recovering = false;
		this.requestFrame();
		return true;
	}

	/** buffers for the budget, the pinned and extra to pin, and a plan; false when the extra cannot fit */
	#rebudget(extra = 0): boolean {
		// the rebuild sizes the buffers on the new device
		if (this.#recovering) return true;
		const limits = this.#gpu.device.limits;
		const room = poolRoom(this.#budget, this.#reserved, extra, limits);
		if (room === null) return false;
		const { frame } = capacities(this.#budget, limits);
		if (room > this.#pool.capacity || frame > this.#frameCapacity) this.#grow(room, frame);
		this.#dirty = true;
		this.requestFrame();
		return true;
	}

	/** a larger pool with its pages in place, and frame buffers over it */
	#grow(capacity: number, frame: number): void {
		const device = this.#gpu.device;
		const held = Math.min(
			(this.#pool.capacity - this.#reserved) / POOL_SHARE,
			this.#frameCapacity / FRAME_SHARE
		);
		device.pushErrorScope('out-of-memory');
		this.#pool.grow(capacity);
		this.#renderer.grow(frame);
		this.#frameCapacity = frame;
		// the last frame's cull went with its work buffer
		this.#rendered = null;
		void device
			.popErrorScope()
			.catch(() => null)
			.then((error) => {
				if (!error || this.#dead || device !== this.#gpu.device) return;
				// the pages went with the buffers that failed, so all starts again within what was held
				this.#quality.cap(held);
				if (!this.#rebuild(this.#gpu)) this.#lose(error.message);
			});
	}

	#feedFor(tree: Tree, loader: Loader): Feed {
		const arrive = () => {
			this.#arrived = true;
			this.requestFrame();
		};
		const objects = new Objects(this.#objects, loader.ids.bind(loader), arrive);
		return new Feed(tree, loader, objects, this.#pool, arrive, this.#reopen);
	}

	/**
	 * a file was missing: a release replaced the world, so open its world.json again at the same
	 * camera; while world.json is unchanged its release is still being written, and the world shown
	 * stays and loads again after a wait
	 */
	#reopen = (): void => {
		const url = this.#url;
		const tree = this.#tree;
		if (this.#reopening || this.#destroyed || url === null) return;
		this.#reopening = true;
		const later = (then: () => void) => {
			this.#reopening = false;
			setTimeout(() => this.#tree === tree && then(), REOPEN_MS);
		};
		const reopen = async () => {
			const manifest = new TextDecoder().decode(await this.#fetch(url, null));
			if (this.#tree !== tree) this.#reopening = false;
			else if (manifest === this.#manifest) later(() => this.#feed?.resume());
			else {
				await this.open(url, { objects: this.#objects });
				this.#reopening = false;
			}
		};
		reopen().catch(() => later(this.#reopen));
	};

	/** the layers' pages draw anew; the plan follows if what they take from it changed */
	#changeLayers(): void {
		this.#redraw = true;
		this.#layered = true;
		this.requestFrame();
	}

	#install(off: () => void): () => void {
		this.requestFrame();
		return () => {
			if (this.#destroyed) return;
			off();
			this.requestFrame();
		};
	}

	/** the render target for the css size, the pixel ratio and the quality scale */
	#fit(): void {
		const [w, h, ratio] = this.#css;
		const r = pixelRatio(w, h, ratio, this.#quality.scale);
		const width = Math.max(1, Math.round(w * r));
		const height = Math.max(1, Math.round(h * r));
		if (width === this.#target[0] && height === this.#target[1]) return;
		this.#target = [width, height];
		this.#canvas.width = width;
		this.#canvas.height = height;
		this.#renderer.resize(width, height);
		this.#dirty = true;
		this.#graphics.reshape();
		this.requestFrame();
	}

	#tick = (now: number): void => {
		this.#raf = 0;
		if (this.#dead || this.#recovering) return;
		if (this.#inFlight >= IN_FLIGHT) {
			this.#behind = true;
			return;
		}
		this.#starting = true;
		for (const fn of this.#frameListeners) fn(now);
		this.#starting = false;
		this.#inFlight++;
		const epoch = this.#epoch;
		void this.#frame(true).done.finally(() => {
			if (epoch !== this.#epoch) return;
			this.#inFlight--;
			if (!this.#behind) return;
			this.#behind = false;
			this.requestFrame();
		});
	};

	#frame(animated: boolean): { done: Promise<void>; cpuMs: number } {
		const now = performance.now();
		const quality = this.#quality;
		const pool = this.#pool;
		const camera = this.#camera;
		const [width, height] = this.#target;
		const far = this.#settings.viewDistance;
		const moved = this.#moved;
		this.#moved = false;

		// floating origin and matrices
		const origin = rebase(this.#origin, [camera.e, camera.n, camera.h]);
		if (origin !== this.#origin) {
			this.#origin = origin;
			pool.setOrigin(origin);
			this.#graphics.reshape();
		}
		const eye = relative(camera, origin);
		viewMatrix(this.#view, eye, camera.yaw * DEG, camera.pitch * DEG);
		perspective(this.#proj, camera.fov * DEG, width / height, NEAR, far);
		const frame: Frame = {
			time: now,
			width,
			height,
			view: new Float32Array(this.#view),
			proj: new Float32Array(this.#proj),
			near: NEAR,
			far,
			camera: Float32Array.from(eye),
			origin
		};
		planes(this.#planes, multiply(this.#viewProj, frame.proj, frame.view));

		// plan
		if (this.#layered) {
			this.#layered = false;
			const layers = this.#layers;
			const { inView, pinned } = this.#planLayers;
			if (layers.pinned !== pinned || layers.inView(this.#planes, this.#origin) !== inView) {
				this.#dirty = true;
			}
		}
		const tree = this.#tree;
		const feed = this.#feed;
		const redraw = this.#arrived || this.#dirty || this.#fading;
		const previous = this.#plan;
		let plan = previous;
		if (tree && feed) {
			const due = !feed.idle && now - this.#plannedAt >= REPLAN_MS;
			const stale = redraw || this.#heading;
			if (!plan || moved || due || stale) {
				plan = this.#replan(tree, now, moved);
			}
		}

		// draw
		let drawn = this.#drawn;
		let fading = this.#fading;
		if (plan && feed) {
			// camera motion can leave the same opaque cover
			if (
				plan !== previous &&
				(redraw ||
					!previous ||
					plan.cut.length !== previous.cut.length ||
					plan.cut.some((page, k) => page !== previous.cut[k]))
			) {
				({ drawn, fading } = this.#fader.update(plan.cut, this.#has, now, this.#budget));
			}
			if (drawn !== this.#drawn) this.#drawnIds = new Set(drawn.map((d) => d.id));
			feed.update(plan, this.#drawnIds, now);
		}
		if (pool.upload(UPLOAD_BYTES) > 0) this.#arrived = true;
		if (drawn !== this.#drawn || this.#arrived || this.#redraw) {
			this.#redraw = false;
			const layers = this.#layers.drawn();
			pool.draw(layers.length ? drawn.concat(layers) : drawn);
		}
		this.#fading = fading;
		this.#drawn = drawn;
		const capsules = this.#graphics.capsules(width / Math.max(1, this.#css[0]));
		if (capsules) this.#renderer.overlay(capsules, origin);
		const heights = this.#measures.splice(0).map((measuring) => this.#measure(measuring, origin));
		// a lost device need not finish its work, and may reject it
		const gone = this.#gone;
		const done = Promise.race([
			this.#renderer.render(frame, this.#planes, this.#options.sky, heights).catch(() => gone),
			gone
		]);
		const epoch = this.#epoch;
		// the canvas holds the frame until the next getCurrentTexture, and toBlob reads it now
		for (const { type, quality, resolve, reject } of this.#captures.splice(0)) {
			const answer = (blob: Blob | null) => (blob ? resolve(blob) : reject(new Error(NO_IMAGE)));
			this.#canvas.toBlob(answer, type, quality);
		}
		this.#rendered = frame;
		if (this.#picks.length) this.#answer();
		const cpuMs = performance.now() - now;

		// what comes next
		const quiet =
			!this.#arrived &&
			!this.#heading &&
			!fading &&
			pool.queued === 0 &&
			(!feed || feed.idle) &&
			(!plan || (plan.load.length === 0 && plan.idx.length === 0));
		if (quiet && this.#idlers.length) {
			const idlers = this.#idlers.splice(0);
			void done.then(() => {
				// a frame the rebuild cut short leaves them to the frames after it
				if (epoch === this.#epoch && !this.#recovering) idlers.forEach((resolve) => resolve());
				else {
					this.#idlers.push(...idlers);
					this.requestFrame();
				}
			});
		}
		if (animated) this.#sample(now, cpuMs, moved);
		this.#report();
		// the feed calls onArrive for whatever it changes, so loads in flight need no frames
		const warming = now < this.#warmUntil;
		const pending = pool.queued > 0 || this.#arrived || this.#heading;
		if (pending || fading || quality.scale < 1 || warming) {
			this.requestFrame();
		}
		return { done, cpuMs };
	}

	/** moved: the camera moved this frame; a resting one plans for itself alone */
	#replan(tree: Tree, now: number, moved: boolean): Plan {
		const camera = this.#camera;
		const pool = this.#pool;
		const [width, height] = this.#target;
		// the full-scale size, so a lower render scale costs sharpness, not detail
		const scale = this.#quality.scale;
		const budget = this.#budget;
		const at = {
			origin: this.#origin,
			width: width / scale,
			height: height / scale,
			tan: Math.tan((camera.fov * DEG) / 2),
			near: NEAR,
			far: this.#settings.viewDistance
		};
		const view: View = { ...at, view: this.#view };
		const layers = (this.#planLayers = {
			inView: this.#layers.inView(this.#planes, this.#origin),
			pinned: this.#layers.pinned
		});
		const options = {
			budget: Math.max(0, budget - layers.inView),
			// pages the fader holds take up to FADE_CAP of the budget beside the plan's
			capacity: pool.capacity - Math.ceil(FADE_CAP * budget) - layers.pinned,
			now,
			predicted: moved ? this.#predict(at) : undefined
		};
		const plan = this.#planner.plan(tree, view, this.#has, options);
		this.#plan = plan;
		this.#plannedAt = now;
		this.#dirty = false;
		this.#heading = options.predicted !== undefined;
		this.#arrived = false;
		return plan;
	}

	/** the view AHEAD_MS along the camera's velocity */
	#predict(at: Omit<View, 'view'>): View | undefined {
		const v = this.#velocity;
		if (v.every((x) => x === 0)) return undefined;
		const c = this.#camera;
		const eye: Point = [
			c.e + v[0] * AHEAD_MS - at.origin[0],
			c.n + v[1] * AHEAD_MS - at.origin[1],
			c.h + v[2] * AHEAD_MS - at.origin[2]
		];
		return { ...at, view: viewMatrix(this.#ahead, eye, c.yaw * DEG, c.pitch * DEG) };
	}

	/**
	 * the waiting picks against the last frame, whose uniforms and cull the gpu still holds; one
	 * that overflowed waits for the next frame, the pick buffer grown by then
	 */
	#answer(): void {
		const frame = this.#rendered!;
		// the next frame rewrites the view before the gpu answers
		const view = this.#view.slice();
		const [cssWidth, cssHeight] = this.#css;
		const size = [frame.width, frame.height] as const;
		const picks = this.#picks.splice(0);
		const pixels = picks.flatMap(({ points }) =>
			points.map(
				([x, y]) =>
					[(x * size[0]) / Math.max(1, cssWidth), (y * size[1]) / Math.max(1, cssHeight)] as const
			)
		);
		const hit = (found: Found | null, pixel: readonly [number, number]): Hit | null =>
			found && {
				point: unproject(pixel, size, found.depth, frame.proj, view, frame.origin),
				normal: found.normal,
				layer: this.#layers.layerOf(found.layer),
				object: found.object,
				token: found.token,
				row: found.row
			};
		void this.#renderer.pick(pixels, frame).then((found) => {
			let at = 0;
			for (const picking of picks) {
				const { points, resolve } = picking;
				const mine = found.slice(at, at + points.length);
				if (this.#dead || !mine.includes(undefined)) {
					resolve(mine.map((f, k) => hit(f ?? null, pixels[at + k])));
				} else {
					this.#picks.push(picking);
					this.requestFrame();
				}
				at += points.length;
			}
		});
	}

	#progressNow(): Progress {
		const feed = this.#feed;
		return {
			planned: this.#plan?.planned ?? 0,
			missing: this.#plan?.missing ?? 0,
			loading: feed !== null && !feed.idle
		};
	}

	/** progress to its listeners when it changed */
	#report(): void {
		const progress = this.#progressNow();
		const last = this.#progress;
		const same =
			progress.planned === last.planned &&
			progress.missing === last.missing &&
			progress.loading === last.loading;
		if (same) return;
		this.#progress = progress;
		for (const fn of this.#progressListeners) fn(progress);
	}

	/** a heights request in this frame's floating origin */
	#measure({ west, south, cells, resolve }: Measuring, origin: Point): HeightsRequest {
		return {
			x: west - origin[0],
			y: south - origin[1],
			cells,
			resolve: (tops) => {
				if (tops) for (let i = 0; i < tops.length; i++) tops[i] += origin[2];
				resolve(tops);
			}
		};
	}

	/** frame timings for stats, and the frame rate controller */
	#sample(now: number, cpuMs: number, moved: boolean): void {
		const quality = this.#quality;
		const { gpuMs } = this.#renderer.stats();
		const interval = now - this.#lastFrame;
		// queued work can span more than the idle-gap threshold
		const consecutive = interval <= Math.max(GAP_MS, 2 * gpuMs, 2 * cpuMs);
		if (consecutive) push(this.#frameMs, interval);
		push(this.#cpuMs, cpuMs);
		this.#lastFrame = now;
		const budget = quality.budget;
		const work = this.#gpu.timestamps ? Math.max(gpuMs, cpuMs) : NaN;
		const plan = this.#plan;
		const loaded = plan ? plan.planned - plan.missing : 0;
		// only moving frames adapt, so a still view stays sharp
		if (quality.sample(interval, now, consecutive && moved, loaded, work)) {
			this.#fit();
			if (quality.budget !== budget) this.#rebudget();
		}
		if (moved) this.#movedAt = now;
		else if (quality.scale < 1 && now - this.#movedAt > STILL_MS) {
			quality.full();
			this.#fit();
		}
	}
}
