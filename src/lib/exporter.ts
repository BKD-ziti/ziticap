/**
 * Export pipeline (WebCodecs via Mediabunny).
 *
 *  Direct path (normal): decode → blend captions straight into the frame's own YUV planes
 *  (see composite.ts) → hardware encode → mux. The picture is never round-tripped through RGB,
 *  the output carries the input's colour space (matrix, range, primaries, transfer — HDR included),
 *  resolution, rotation metadata and frame timestamps. Audio packets are copied bit-for-bit.
 *
 *  GPU read path (frames the browser keeps opaque, e.g. iPhone HDR/10-bit HEVC on Safari or on
 *  Chrome for Mac): upload each frame to WebGL with colour management off, undo the browser's
 *  measured YUV→RGB step to get the source's own Y′CbCr back (see opaque.ts), then continue exactly
 *  like the direct path. Colours and HDR are kept.
 *
 *  Canvas path (last resort): draw on a 2D canvas, convert on the GPU using the source's matrix and
 *  range. The browser colour-manages canvas drawing, so colours can shift slightly and HDR becomes SDR.
 */
import {
  BufferTarget,
  Conversion,
  ConversionCanceledError,
  Mp4OutputFormat,
  Output,
  Quality,
  StreamTarget,
  VideoSample,
  WebMOutputFormat,
  canEncodeVideo,
  getFirstEncodableVideoCodec,
  VideoSampleSink,
  VideoSampleSource,
  type ConversionVideoOptions,
  type OutputFormat,
  type Target,
  type VideoCodec,
} from 'mediabunny';
import { openInput } from './media';
import { captionFrameKey, captionRect, drawCaptions, drawCue, visibleCue } from './render';
import { YuvCompositor, compositeSupported, type Overlay } from './composite';
import { ensureFont } from './fonts';
import { Yuv420Converter } from './yuv';
import { YuvScaler, scalerSupported, targetSize, type OutputResolution } from './scale';
import { OpaqueFrameReader, likelyHighBitDepth } from './opaque';
import type { CaptionStyle, Cue, MediaInfo } from './types';
import { isPhoneOrTablet, updateInflight } from './device';

export type ExportQuality = 'match' | 'high' | 'smaller';

/** 'auto' picks the best path for the file; 'gpu' and 'canvas' force a fallback (used for retries and testing). */
export type ExportPipeline = 'auto' | 'gpu' | 'canvas';
type PipelineUsed = 'direct' | 'gpu' | 'canvas';

export interface ExportOptions {
  quality: ExportQuality;
  /** Which pipeline to use. Default 'auto' (with automatic fallback if a path fails on this device). */
  pipeline?: ExportPipeline;
  /** @deprecated Same as pipeline: 'canvas'. */
  forceRgb?: boolean;
  /** Output size. 'original' keeps the source size; 1080p/4K resize, always keeping the aspect ratio. */
  resolution?: OutputResolution;
  onProgress: (p: number, etaSec: number | null) => void;
  signal: AbortSignal;
}

export interface ExportResult {
  file: File;
  codec: string;
  width: number;
  height: number;
  bitrate: number | null;
  notes: string[];
  /** Name of the file in on-device storage (OPFS) when the export was written there. */
  stored?: string | null;
}

export function webCodecsSupported(): boolean {
  return typeof VideoEncoder !== 'undefined' && typeof VideoDecoder !== 'undefined';
}

type TargetInfo = { target: Target; streaming: boolean; kind: string; stored: string | null; finish: (name: string, mime: string) => Promise<File> };

/**
 * Bytes the muxer gathers before each disk write. Small enough that phones never hold much of the
 * file in memory, large enough that writes stay efficient.
 */
const WRITE_CHUNK = 4 * 2 ** 20;

/**
 * Where the exported file is written. Disk-backed (OPFS) output keeps memory flat on phones,
 * even for long 4K videos:
 *  1. A worker with a sync access handle — Safari/iOS 15.2+, Chrome/Android 102+, Firefox 111+.
 *     Bytes go straight into the file. (Measured in Chrome: the stream writer below keeps every chunk
 *     alive as a blob in the browser process until garbage collection runs, ~400 MB for a 4-minute
 *     1080p export; this path holds one 4 MB chunk.)
 *  2. FileSystemWritableFileStream — where workers can't open a sync handle.
 *  3. In memory — last resort, only for exports small enough to fit (see exportOnce).
 */
async function makeTarget(ext: string): Promise<TargetInfo> {
  let root: FileSystemDirectoryHandle | null = null;
  const name = `ziticap-export-${Date.now()}.${ext}`;
  try {
    root = await navigator.storage.getDirectory();
    // Clear exports from previous sessions.
    for await (const [n] of (root as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries()) {
      if (n.startsWith('ziticap-export-')) await root.removeEntry(n).catch(() => {});
    }
    forgetSavedExport();
  } catch {
    root = null;
  }
  const fromDisk = (handle: FileSystemFileHandle) => async (fileName: string, mime: string) => {
    const f = await handle.getFile();
    return new File([f], fileName, { type: mime });
  };

  if (root) {
    let worker: Worker | null = null;
    try {
      const w = new Worker(new URL('./opfs.worker.ts', import.meta.url), { type: 'module' });
      worker = w;
      const call = (msg: unknown, transfer: Transferable[] = []) =>
        new Promise<void>((resolve, reject) => {
          w.onmessage = (e) => (e.data?.ok ? resolve() : reject(new Error(e.data?.error ?? 'write failed')));
          w.onerror = (e) => {
            e.preventDefault?.();
            reject(new Error(e.message || 'storage worker failed'));
          };
          w.postMessage(msg, transfer);
        });
      await call({ type: 'open', name });
      const writable = new WritableStream<{ type: 'write'; data: Uint8Array; position: number }>({
        write: (chunk) => {
          const data = chunk.data.slice(); // own the bytes so they can be transferred
          return call({ type: 'write', data, position: chunk.position }, [data.buffer]);
        },
        close: async () => {
          await call({ type: 'close' });
          w.terminate();
        },
        abort: () => w.terminate(),
      });
      const handle = await root.getFileHandle(name);
      return { target: new StreamTarget(writable, { chunked: true, chunkSize: WRITE_CHUNK }), streaming: true, kind: 'opfs-worker', stored: name, finish: fromDisk(handle) };
    } catch (e) {
      worker?.terminate();
      console.info('[ziticap] sync-handle writer unavailable, trying the stream writer:', (e as Error)?.message ?? e);
    }
    try {
      const handle = await root.getFileHandle(name, { create: true });
      const createWritable = (handle as FileSystemFileHandle & { createWritable?: () => Promise<FileSystemWritableFileStream> }).createWritable;
      if (typeof createWritable !== 'function') throw new Error('no createWritable');
      const writable = await createWritable.call(handle);
      return { target: new StreamTarget(writable as unknown as WritableStream, { chunked: true, chunkSize: WRITE_CHUNK }), streaming: true, kind: 'opfs', stored: name, finish: fromDisk(handle) };
    } catch {
      /* fall back to memory */
    }
  }
  const target = new BufferTarget();
  return { target, streaming: false, kind: 'memory', stored: null, finish: async (fileName, mime) => new File([target.buffer!], fileName, { type: mime }) };
}

/** Rough size of the finished file, for storage and memory checks. */
function estimateBytes(media: MediaInfo, videoBitrate: number | null): number {
  const v = videoBitrate ?? media.videoBitrate ?? 8e6;
  const a = media.hasAudio ? 320e3 : 0;
  return ((v + a) * Math.max(1, media.duration)) / 8;
}

const mb = (b: number) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.ceil(b / 1e6)} MB`);

/** Free on-device storage the browser will give us, or null when it won't say. */
async function freeStorage(): Promise<number | null> {
  try {
    const e = await navigator.storage?.estimate?.();
    if (e && typeof e.quota === 'number' && typeof e.usage === 'number') return e.quota - e.usage;
  } catch {
    /* unknown */
  }
  return null;
}

function pickContainer(media: MediaInfo): { kind: 'mp4' | 'webm'; ext: string; mime: string } {
  const c = media.container.toLowerCase();
  if (c.includes('webm')) return { kind: 'webm', ext: 'webm', mime: 'video/webm' };
  return { kind: 'mp4', ext: 'mp4', mime: 'video/mp4' };
}

function makeFormat(kind: 'mp4' | 'webm', streaming: boolean): OutputFormat {
  if (kind === 'webm') return new WebMOutputFormat();
  // Fast Start (moov first) so the file plays instantly when uploaded/streamed.
  return new Mp4OutputFormat({ fastStart: streaming ? 'reserve' : 'in-memory' });
}

/** Estimate a bitrate that matches the source's quality for the chosen codec. */
function targetBitrate(media: MediaInfo, codec: VideoCodec, q: ExportQuality, W: number, H: number): number | null {
  // When resizing, scale the source's bitrate with the pixel count (sub-linearly: detail doesn't grow 1:1).
  const pxRatio = (W * H) / Math.max(1, media.width * media.height);
  const sizeK = Math.pow(pxRatio, 0.75);
  const fps = media.fps && media.fps > 0 ? Math.min(media.fps, 120) : 30;
  // Rough relative efficiency vs H.264.
  const eff: Record<string, number> = { avc: 1, hevc: 0.6, vp9: 0.65, av1: 0.5, vp8: 1.1 };
  const srcEff = eff[media.videoCodec ?? 'avc'] ?? 1;
  const dstEff = eff[codec] ?? 1;
  const bppFloor = q === 'high' ? 0.12 : q === 'smaller' ? 0.035 : 0.075; // bits per pixel per frame for H.264
  const floor = W * H * fps * bppFloor * dstEff;
  if (q === 'smaller') return Math.round(floor);
  if (!media.videoBitrate) return Math.round(floor * 1.4);
  const matched = ((media.videoBitrate * dstEff) / srcEff) * sizeK;
  // Captions add hard edges that need a few extra bits to stay crisp.
  const want = q === 'high' ? matched * 1.5 : matched * 1.1;
  return Math.round(Math.min(150e6, Math.max(want, floor)));
}

/**
 * Progress at most ~4 times a second (the UI re-renders on each call; per-frame updates waste
 * battery on phones), plus a crash breadcrumb so a reload can say how far the export got.
 */
function progressReporter(onProgress: ExportOptions['onProgress'], start: number) {
  let last = 0;
  return (p: number) => {
    const now = performance.now();
    if (now - last < 250 && p < 0.999) return;
    last = now;
    p = Math.min(0.999, Math.max(0, p));
    onProgress(p, p > 0.03 ? ((now - start) / 1000 / p) * (1 - p) : null);
    updateInflight({ progress: Math.round(p * 100) });
  };
}

/** Last export's path and timing, shown in Settings → Diagnostics. */
function rememberExport(info: Record<string, unknown>) {
  try {
    localStorage.setItem('ziticap:lastexport', JSON.stringify({ ...info, at: new Date().toISOString() }));
  } catch {
    /* ignore */
  }
}

export async function exportVideo(file: File, media: MediaInfo, cues: Cue[], style: CaptionStyle, opts: ExportOptions): Promise<ExportResult> {
  const forced = opts.forceRgb ? 'canvas' : opts.pipeline && opts.pipeline !== 'auto' ? opts.pipeline : null;
  let pipeline: ExportPipeline = forced ?? 'auto';
  for (;;) {
    const used: { path: PipelineUsed | null } = { path: null };
    try {
      return await exportOnce(file, media, cues, style, { ...opts, pipeline }, used);
    } catch (e) {
      if ((e as Error).name === 'AbortError' || opts.signal.aborted) throw e;
      // A full disk fails every path the same way: say so instead of retrying.
      if ((e as Error)?.name === 'QuotaExceededError' || /quota|no space|device may be full|storage.*full/i.test((e as Error)?.message ?? ''))
        throw new Error('This device ran out of storage while saving the export. Free up some space and try again.');
      if (forced) throw e;
      // Something on this device didn't like that path: step down to the next one that keeps colours
      // (direct → GPU read), and only then to the canvas path.
      const next: ExportPipeline | null = used.path === 'direct' ? 'gpu' : used.path === 'gpu' ? 'canvas' : null;
      if (!next) throw e;
      console.warn(`[ziticap] ${used.path} export failed, retrying via the ${next} path`, e);
      pipeline = next;
    }
  }
}

const sameColorSpace = (a: VideoColorSpaceInit | null | undefined, b: VideoColorSpaceInit) =>
  !!a && (a.primaries ?? null) === (b.primaries ?? null) && (a.transfer ?? null) === (b.transfer ?? null) && (a.matrix ?? null) === (b.matrix ?? null) && !!a.fullRange === !!b.fullRange;

async function exportOnce(
  file: File,
  media: MediaInfo,
  cues: Cue[],
  style: CaptionStyle,
  opts: ExportOptions,
  used: { path: PipelineUsed | null },
): Promise<ExportResult> {
  if (!webCodecsSupported()) throw new Error('This browser can’t encode video. Use a current Chrome, Edge, Safari (iOS 17+), or Firefox.');
  const cont = pickContainer(media);
  const { target, streaming, finish, stored, kind: targetKind } = await makeTarget(cont.ext);
  console.info(`[ziticap] writing export to ${targetKind}`);
  const output = new Output({ format: makeFormat(cont.kind, streaming), target });
  const input = openInput(file);
  const notes: string[] = [];
  const baseName = media.name.replace(/\.[^.]+$/, '');
  let wakeLock: { release(): Promise<void> } | null = null;
  let gpuReaderToDispose: OpaqueFrameReader | null = null;
  try {
    wakeLock = await (navigator as unknown as { wakeLock?: { request(t: string): Promise<{ release(): Promise<void> }> } }).wakeLock?.request('screen') ?? null;
  } catch {
    /* optional */
  }

  try {
    const vTrack = await input.getPrimaryVideoTrack();
    if (!vTrack) throw new Error('No video track found.');
    const sorted = [...cues].sort((a, b) => a.start - b.start);

    // ---------- Burn-in ----------
    await ensureFont(style, sorted);
    const firstTs = await input.getFirstTimestamp().catch(() => 0);
    const trackCS = await vTrack.getColorSpace().catch(() => ({}) as VideoColorSpaceInit);
    const rotation = vTrack.rotation;
    const flip = await vTrack.getFlip().catch(() => false);
    const par = vTrack.pixelAspectRatio;

    // Look at one decoded frame to learn the decoder's pixel format and colour interpretation.
    let probeFormat: string | null = null;
    let probeCS: VideoColorSpaceInit = {};
    let probed = false;
    let probeW = vTrack.codedWidth;
    let probeH = vTrack.codedHeight;
    try {
      const s = await new VideoSampleSink(vTrack).getSample(await vTrack.getFirstTimestamp());
      if (s) {
        probed = true;
        probeFormat = s.format;
        probeCS = { ...s.colorSpace } as VideoColorSpaceInit;
        probeW = s.visibleRect.width;
        probeH = s.visibleRect.height;
        s.close();
      }
    } catch (e) {
      console.warn('[ziticap] frame probe failed', e);
    }
    // What the decoded pixels actually are. The decoder's own description of its frames comes first:
    // it's what the browser itself uses to show them, and some decoders hand back frames in a different
    // range or matrix than the file declares (e.g. full-range frames from a limited-range file). Gaps are
    // filled from the file's tags, then the way players fill them (BT.709 for HD, BT.601 for SD).
    // Opaque (format null) frames still carry a colour space, so they count as YUV here.
    const frameIsYuv = probed && (probeFormat === null || !/^(RGB|BGR)/.test(probeFormat));
    const sd = Math.min(vTrack.displayWidth, vTrack.displayHeight) < 720;
    const fallbackCS: VideoColorSpaceInit = sd
      ? { primaries: 'smpte170m', transfer: 'smpte170m', matrix: 'smpte170m', fullRange: false }
      : { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: false };
    const pick = <K extends keyof VideoColorSpaceInit>(k: K) =>
      ((frameIsYuv ? probeCS[k] : undefined) ?? trackCS[k] ?? fallbackCS[k] ?? null) as VideoColorSpaceInit[K];
    const tags: VideoColorSpaceInit = { primaries: pick('primaries'), transfer: pick('transfer'), matrix: pick('matrix'), fullRange: pick('fullRange') ?? false };
    const disagree = frameIsYuv ? (['primaries', 'transfer', 'matrix', 'fullRange'] as const).filter((k) => probeCS[k] != null && trackCS[k] != null && probeCS[k] !== trackCS[k]) : [];
    if (disagree.length)
      console.warn(`[ziticap] decoder describes its frames differently from the file (${disagree.map((k) => `${k}: ${probeCS[k]} vs ${trackCS[k]}`).join(', ')}); using the decoder's description, which matches the pixels`);
    if (!trackCS.primaries && !trackCS.matrix && !trackCS.transfer) notes.push(`Source had no colour tags; output is labelled with the colour space it decodes as (${tags.matrix}), so it looks identical.`);
    console.info(`[ziticap] source frames: ${probeFormat ?? 'opaque'} ${probeW}×${probeH}, rotation ${rotation}, file colour ${JSON.stringify(trackCS)}, frame colour ${JSON.stringify(probeCS)}`);

    // Output display size (resolution preset, aspect ratio preserved).
    const [DW, DH] = targetSize(vTrack.displayWidth, vTrack.displayHeight, opts.resolution ?? 'original');
    const resized = DW !== vTrack.displayWidth || DH !== vTrack.displayHeight;
    const quarter = rotation === 90 || rotation === 270;
    // Direct and GPU paths composite into the source's own YUV (exact colour space, rotation kept as
    // metadata), so they share the same geometry requirements.
    const pipeline: ExportPipeline = opts.forceRgb ? 'canvas' : opts.pipeline ?? 'auto';
    const yuvGeometry = !flip && par.num === par.den && probeW % 2 === 0 && probeH % 2 === 0;
    const even = (v: number) => (v % 2 ? v - 1 : v);
    const codedW = even(resized ? (quarter ? DH : DW) : probeW);
    const codedH = even(resized ? (quarter ? DW : DH) : probeH);
    let path: PipelineUsed = 'canvas';
    let gpuReader: OpaqueFrameReader | null = null;
    if (pipeline === 'auto' && yuvGeometry && compositeSupported(probeFormat) && (!resized || scalerSupported(probeFormat))) path = 'direct';
    else if (pipeline !== 'canvas' && yuvGeometry) {
      // Frames we can't read as planes (opaque GPU frames, e.g. 10-bit HEVC on Safari / Chrome for Mac):
      // read them through WebGL with the browser's conversion measured and undone. Calibrate with the
      // colour space the real frames carry, so the browser treats the test colours exactly the same way.
      gpuReader = OpaqueFrameReader.create(probed ? probeCS : tags, likelyHighBitDepth(tags, media.hdr) ? 10 : 8, probeW, probeH, codedW, codedH);
      gpuReaderToDispose = gpuReader;
      if (gpuReader) path = 'gpu';
    }
    used.path = path;
    const direct = path !== 'canvas';
    // Encoded frame size: coded (pre-rotation) size on the direct/GPU paths, display size on the canvas path.
    const W = direct ? codedW : even(DW);
    const H = direct ? codedH : even(DH);
    if (resized) notes.push(`${DW * DH > vTrack.displayWidth * vTrack.displayHeight ? 'Upscaled' : 'Downscaled'} from ${vTrack.displayWidth}×${vTrack.displayHeight} to ${DW}×${DH} (bicubic); captions are rendered natively at the new size.`);

    const supported = output.format.getSupportedVideoCodecs();
    const preferred: VideoCodec[] = [];
    if (media.videoCodec && supported.includes(media.videoCodec as VideoCodec)) preferred.push(media.videoCodec as VideoCodec);
    const fallbacks: VideoCodec[] = cont.kind === 'webm' ? ['vp9', 'av1', 'vp8'] : ['avc', 'hevc', 'av1', 'vp9'];
    for (const c of fallbacks) if (supported.includes(c) && !preferred.includes(c)) preferred.push(c);

    let codec: VideoCodec | null = null;
    let bitrate: number | null = null;
    for (const c of preferred) {
      const br = targetBitrate(media, c, opts.quality, W, H);
      if (await canEncodeVideo(c, { width: W, height: H, quality: br ? new Quality({ bitrate: br }) : new Quality('high') })) {
        codec = c;
        bitrate = br;
        break;
      }
    }
    if (!codec) {
      codec = await getFirstEncodableVideoCodec(preferred, { width: W, height: H });
      bitrate = codec ? targetBitrate(media, codec, opts.quality, W, H) : null;
    }
    if (!codec)
      throw new Error(
        resized
          ? `This device can’t encode ${DW}×${DH} video. Choose “Original” resolution, or export on a newer phone or a computer.`
          : `This device can’t encode ${W}×${H} video. Try a desktop browser.`,
      );
    if (media.videoCodec && codec !== media.videoCodec) notes.push(`Re-encoded as ${codec.toUpperCase()} (this browser can’t encode ${media.videoCodec.toUpperCase()}).`);

    // Don't start what can't finish: check storage up front, and never build a long video in memory on a phone.
    const estimate = estimateBytes(media, bitrate);
    if (streaming) {
      const free = await freeStorage();
      if (free !== null && free < estimate * 1.1)
        throw new Error(`Not enough free storage for this export (it needs about ${mb(estimate)}, ${mb(Math.max(0, free))} is available). Free up some space on this device and try again.`);
    } else if (estimate > (isPhoneOrTablet() ? 200e6 : 1.5e9)) {
      throw new Error(
        `This browser won’t let ZitiCap write to on-device storage (Private Browsing does this), so this ${mb(estimate)} video would have to be built in memory, which would crash. Open ZitiCap in a regular (not private) tab and try again.`,
      );
    }
    updateInflight({ stage: 'encode', path, target: targetKind, codec, size: `${W}x${H}`, estimate: mb(estimate) }, true);

    let shift: number | null = null;
    const timeOf = (s: VideoSample) => {
      if (shift === null) shift = firstTs > 0.1 && s.timestamp < firstTs - 0.05 ? firstTs : 0;
      return s.timestamp + shift;
    };
    const quality = bitrate ? new Quality({ bitrate, bitrateMode: 'variable' }) : new Quality('high');

    if (direct) {
      // Tag the output with exactly the colour space the decoded pixels are in (see `tags` above).
      // An untagged file is shown by browsers and phones using the decoder's assumption (BT.709 for HD,
      // BT.601 for SD). Encoders can't write "unspecified" (they'd silently substitute and convert), so we
      // label the output with exactly the colour space the source is decoded and displayed in.
      const comp = new YuvCompositor(resized || gpuReader ? 'I420' : probeFormat!, W, H, rotation, tags, tags);
      // Frames that need converting before compositing: opaque GPU frames, or a 1080p/4K resize.
      const reader: { layout: PlaneLayout[]; scale(s: VideoSample): Promise<Uint8Array<ArrayBuffer>> } | null =
        gpuReader ?? (resized ? new YuvScaler(probeFormat!, probeW, probeH, W, H) : null);
      const hdrNote = `${media.hdr ? 'HDR' : 'High bit-depth'} colour space kept (${[tags.primaries, tags.transfer].filter(Boolean).join(' / ') || 'as source'}); encoded at 8-bit, the depth this browser can encode.`;
      if (gpuReader) {
        notes.push('This browser keeps this video’s frames on the GPU, so ZitiCap measured its colour conversion and reversed it to keep the original colours.');
        if (likelyHighBitDepth(tags, media.hdr)) notes.push(hdrNote);
      } else if (resized && probeFormat && /P1[02]/.test(probeFormat)) notes.push(hdrNote);
      // Untouched frames can only skip the copy if the file is fully tagged and the decoder reports the same tags.
      // (For untagged files, decoders report defaults but treat frames as "unspecified", which encoders then convert.)
      const fullyTagged = !!(trackCS.primaries && trackCS.transfer && trackCS.matrix && trackCS.fullRange != null);
      const sameTags = (cs: VideoColorSpaceInit) =>
        fullyTagged &&
        (cs.primaries ?? null) === tags.primaries && (cs.transfer ?? null) === tags.transfer && (cs.matrix ?? null) === tags.matrix && !!cs.fullRange === !!tags.fullRange;
      if (comp.downconvert) notes.push(hdrNote);
      console.info(`[ziticap] export ${W}x${H} rot ${rotation} ${codec} @ ${bitrate ?? 'auto'} bps · ${path} ${probeFormat ?? 'opaque'} compositing · tags ${JSON.stringify(tags)}`);
      // Mediabunny would re-render rotated frames through RGB if we used a per-frame callback, so the video
      // track is driven here directly: decode → composite in YUV → encode, keeping the input's rotation matrix.
      // WebM: start the timeline at the true first timestamp (slightly negative with Opus pre-skip) so every
      // audio packet can be copied instead of re-encoding the first one; video is offset to match.
      // MP4 represents encoder priming with an edit list, so its timeline starts at 0 as usual.
      const trimStart = cont.kind === 'webm' ? firstTs : Math.max(0, firstTs);
      const stats = await vTrack.computePacketStats().catch(() => null);
      // The file's colour label (MP4 'colr' box / WebM Colour element) is written from what the encoder
      // reports. Some encoders (Safari, some hardware encoders) report nothing or their own default, and
      // the file then gets no label and plays in the wrong colours. Encoders don't convert YUV input, so
      // the frames' colour space is the truth: always label the file with it.
      let reported = false;
      const vSource = new VideoSampleSource({
        codec,
        quality,
        onEncodedPacket: (_packet, meta) => {
          const dc = meta?.decoderConfig;
          if (!dc) return;
          if (!reported && !sameColorSpace(dc.colorSpace, tags))
            console.warn(`[ziticap] encoder reported colour space ${JSON.stringify(dc.colorSpace ?? null)}; labelling the file ${JSON.stringify(tags)} (the frames' colour space)`);
          reported = true;
          dc.colorSpace = { ...tags };
        },
      });
      output.addVideoTrack(vSource, {
        transformationMatrix: await vTrack.getTransformationMatrix(),
        maximumPacketCount: (stats?.packetCount ?? Math.ceil(media.duration * 240)) + 64,
      });
      const conversion = await Conversion.init({ input, output, composable: true, showWarnings: false, tracks: 'all', video: { discard: true }, audio: {}, trim: { start: trimStart } });
      if (media.hasAudio && !conversion.utilizedTracks.some((t) => t.type === 'audio')) {
        throw new Error('This browser can’t carry over the audio of this file, so the export was stopped (no silent videos!). Try Chrome or update iOS.');
      }
      const tags0 = await input.getMetadataTags().catch(() => null);
      if (tags0) {
        const { creationTime: _drop, ...rest } = tags0 as Record<string, unknown>;
        void _drop;
        output.setMetadataTags(rest);
      }
      comp.timestampOffsetUs = -Math.round(trimStart * 1e6);
      let canceled = false;
      const onAbort = () => {
        canceled = true;
        void conversion.cancel();
      };
      opts.signal.addEventListener('abort', onAbort);
      const start = performance.now();
      await output.start();
      const timing = { scale: 0, composite: 0, encode: 0, frames: 0 };
      // Captions for one frame. Frames whose captions look the same share a key, so each caption state
      // is drawn and read back once instead of on every frame.
      const overlayAt = (t: number): Overlay | null => {
        const cue = visibleCue(sorted, t);
        if (!cue || !cue.words.length) return null;
        return {
          key: captionFrameKey(cue, t, style),
          draw: (ctx) => {
            drawCue(ctx, DW, DH, t, cue, style);
            return captionRect(ctx, cue, style, DW, DH);
          },
        };
      };
      // Audio is copied in step with the video, about a second ahead. Letting it run free makes the
      // reader race through the whole file while the video is still near the start, and the data
      // between the two positions piles up in memory (measured: +280 MB on a 4-minute 1080p export).
      const AUDIO_LEAD = 1;
      let audioUntil = -Infinity;
      const report = progressReporter(opts.onProgress, start);
      try {
        const sink = new VideoSampleSink(vTrack);
        for await (const sample of sink.samples()) {
          try {
            if (canceled || opts.signal.aborted) throw new DOMException('Canceled', 'AbortError');
            if (sample.timestamp + sample.duration <= trimStart) continue;
            const outT = sample.timestamp - trimStart;
            if (outT >= audioUntil) {
              audioUntil = outT + AUDIO_LEAD;
              await conversion.execute({ until: audioUntil });
            }
            const t = timeOf(sample);
            let frame: VideoFrame | null;
            if (reader) {
              const t0 = performance.now();
              const buf = await reader.scale(sample);
              const t1 = performance.now();
              frame = comp.frameFromBuffer(buf, reader.layout, sample.microsecondTimestamp, sample.microsecondDuration, DW, DH, overlayAt(t));
              timing.scale += t1 - t0;
              timing.composite += performance.now() - t1;
            } else {
              const t1 = performance.now();
              frame = await comp.composite(sample, DW, DH, overlayAt(t));
              if (!frame && (trimStart !== 0 || !sameTags(sample.colorSpace as VideoColorSpaceInit))) frame = await comp.copyFrame(sample);
              timing.composite += performance.now() - t1;
            }
            const te = performance.now();
            if (frame) {
              const out = new VideoSample(frame);
              await vSource.add(out);
              out.close();
            } else await vSource.add(sample);
            timing.encode += performance.now() - te;
            timing.frames++;
            report(outT / Math.max(0.001, media.duration));
          } finally {
            sample.close();
          }
        }
        vSource.close();
        await conversion.execute(); // the rest of the audio
      } catch (e) {
        canceled = true;
        void conversion.cancel();
        throw opts.signal.aborted ? new DOMException('Canceled', 'AbortError') : e;
      } finally {
        opts.signal.removeEventListener('abort', onAbort);
      }
      await output.finalize();
      const per = (v: number) => (v / Math.max(1, timing.frames)).toFixed(1);
      console.info(`[ziticap] ${timing.frames} frames · per frame: scale ${per(timing.scale)} ms, captions ${per(timing.composite)} ms, encode wait ${per(timing.encode)} ms`);
      rememberExport({ path, target: targetKind, codec, size: `${W}x${H}`, frames: timing.frames, seconds: Math.round((performance.now() - start) / 1000) });
      const name = `${baseName}-captioned.${cont.ext}`;
      return { file: await finish(name, cont.mime), codec, width: DW, height: DH, bitrate, notes, stored };
    } else {
      // Canvas fallback: draw the frame on a canvas, then convert on the GPU using the source's matrix and range.
      // The browser colour-manages canvas drawing, so this is only used when the direct and GPU paths can't run.
      if (W !== DW || H !== DH) notes.push(`Trimmed 1px to ${W}×${H} (encoders require even dimensions).`);
      // (The canvas draw below also performs any 1080p/4K resize.)
      const tr = trackCS.transfer as string | null | undefined;
      const hdr = media.hdr || tr === 'pq' || tr === 'hlg';
      const canvas: OffscreenCanvas | HTMLCanvasElement =
        typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(W, H) : Object.assign(document.createElement('canvas'), { width: W, height: H });
      const ctx = canvas.getContext('2d', { alpha: false }) as OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
      if (!ctx) throw new Error('Canvas unavailable.');
      ctx.imageSmoothingQuality = 'high';
      const outCS: VideoColorSpaceInit = hdr ? { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: false } : tags;
      if (hdr) notes.push('HDR source on this browser: exported in standard dynamic range (BT.709), so colours and brightness will differ from the original.');
      else notes.push('Used this browser’s compatibility path; colours can differ slightly from the original.');
      let yuv: Yuv420Converter | null = null;
      if (Yuv420Converter.supported(W, H)) {
        try {
          yuv = new Yuv420Converter(W, H, outCS);
          if (!yuv.selfTest()) yuv = null;
        } catch {
          yuv = null;
        }
      }
      if (!yuv) notes.push('Colour tags could not be matched exactly on this browser.');
      console.info(`[ziticap] export ${W}x${H} ${codec} @ ${bitrate ?? 'auto'} bps · RGB path · ${yuv ? 'GPU YUV ' + JSON.stringify(outCS) : 'canvas'}`);
      const videoOptions: ConversionVideoOptions = {
        codec,
        quality,
        forceTranscode: true,
        allowTransformationMetadata: false,
        processedWidth: W,
        processedHeight: H,
        process: (sample) => {
          const t = timeOf(sample);
          sample.drawWithFit(ctx, { fit: 'fill' });
          drawCaptions(ctx, W, H, t, sorted, style);
          if (yuv) return new VideoSample(yuv.convert(canvas, sample.microsecondTimestamp, sample.microsecondDuration));
          return canvas;
        },
      };

    const conversion = await Conversion.init({
      input,
      output,
      showWarnings: false,
      tracks: 'all',
      video: (track) => (track.id === vTrack.id ? videoOptions : { discard: true }),
      // Audio is copied untouched whenever the container allows it.
      audio: {},
    });
    if (!conversion.isValid) throw new Error('This file can’t be converted: ' + conversion.discardedTracks.map((d) => d.reason).join(', '));
    if (media.hasAudio && !conversion.utilizedTracks.some((t) => t.type === 'audio')) {
      throw new Error('This browser can’t carry over the audio of this file, so the export was stopped (no silent videos!). Try Chrome or update iOS.');
    }
    const start = performance.now();
    const report = progressReporter(opts.onProgress, start);
    conversion.onProgress = (p) => report(p);
    const onAbort = () => void conversion.cancel();
    opts.signal.addEventListener('abort', onAbort);
    await conversion.execute();
    opts.signal.removeEventListener('abort', onAbort);
    const name = `${baseName}-captioned.${cont.ext}`;
    return { file: await finish(name, cont.mime), codec, width: DW, height: DH, bitrate, notes, stored };
    }
  } catch (e) {
    if (output.state !== 'finalized' && output.state !== 'canceled') await output.cancel().catch(() => {});
    if (e instanceof ConversionCanceledError) throw new DOMException('Canceled', 'AbortError');
    throw e;
  } finally {
    input.dispose();
    gpuReaderToDispose?.dispose();
    wakeLock?.release().catch(() => {});
  }
}

// ---------------- the finished export survives a reload ----------------
// The export is a file in on-device storage until the next export replaces it. If the page reloads
// before it's saved (a phone running out of memory in the share sheet, switching apps for too
// long), the same file is offered again instead of the work being lost.

const SAVED_KEY = 'ziticap:savedexport';
type SavedExport = { stored: string; name: string; type: string; size: number; codec: string; width: number; height: number; bitrate: number | null; projectId: string };

export function rememberSavedExport(res: ExportResult, projectId: string) {
  if (!res.stored) return;
  const s: SavedExport = { stored: res.stored, name: res.file.name, type: res.file.type, size: res.file.size, codec: res.codec, width: res.width, height: res.height, bitrate: res.bitrate, projectId };
  try {
    localStorage.setItem(SAVED_KEY, JSON.stringify(s));
  } catch {
    /* ignore */
  }
}

function forgetSavedExport() {
  try {
    localStorage.removeItem(SAVED_KEY);
  } catch {
    /* ignore */
  }
}

/** This project's last finished export, if it's still in on-device storage. */
export async function findSavedExport(projectId: string): Promise<ExportResult | null> {
  try {
    const s = JSON.parse(localStorage.getItem(SAVED_KEY) ?? 'null') as SavedExport | null;
    if (!s || s.projectId !== projectId) return null;
    const root = await navigator.storage.getDirectory();
    const f = await (await root.getFileHandle(s.stored)).getFile();
    if (f.size !== s.size) return null;
    return { file: new File([f], s.name, { type: s.type }), codec: s.codec, width: s.width, height: s.height, bitrate: s.bitrate, notes: [], stored: s.stored };
  } catch {
    return null;
  }
}

/** Save a file: native share sheet on phones (→ "Save Video" to Photos), download elsewhere. */
export async function saveFile(file: File, preferShare: boolean): Promise<'shared' | 'downloaded'> {
  const nav = navigator as Navigator & { canShare?: (d: ShareData) => boolean };
  if (preferShare && nav.canShare?.({ files: [file] })) {
    try {
      await nav.share({ files: [file], title: file.name });
      return 'shared';
    } catch (e) {
      if ((e as Error).name === 'AbortError') return 'shared';
    }
  }
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return 'downloaded';
}

export function downloadText(text: string, name: string, mime = 'text/plain') {
  const file = new File([text], name, { type: `${mime};charset=utf-8` });
  void saveFile(file, false);
}
