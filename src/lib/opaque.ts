/**
 * Reads decoded frames whose YUV planes the browser won't hand over (VideoFrame.format === null).
 *
 * Safari, and Chrome on a Mac with hardware decoding, return 10-bit HEVC frames — iPhone HDR video,
 * the iPhone camera's default — as opaque GPU images. Drawing one on a 2D canvas colour-manages it:
 * HDR is tone-mapped to SDR and colours are converted to the screen's sRGB space, so an export made
 * that way no longer matches the original.
 *
 * Here the frame is uploaded to WebGL with colour management turned off
 * (UNPACK_COLORSPACE_CONVERSION_WEBGL = NONE). What's left is the browser's plain Y′CbCr → R′G′B′
 * matrix step, which is affine. That step is *measured* on this device, using test colours in the
 * video's own colour space, then inverted in a shader. The result is the source's own Y′CbCr (HDR
 * included, same matrix, range, primaries and transfer) as 8-bit I420 at the output size, ready for
 * the same caption compositor the direct path uses.
 *
 * If the measurement shows the browser still converts colours (anything that isn't affine, such as
 * tone mapping), `create()` returns null and the exporter falls back to the canvas path.
 */
import type { ColorTags } from './composite';

const VS = `#version 300 es
in vec2 p;
void main() { gl_Position = vec4(p, 0.0, 1.0); }`;

const FS = `#version 300 es
precision highp float;
precision highp int;
uniform sampler2D src;
uniform vec2 srcSize;    // source frame size (pixels)
uniform vec2 dstY;       // output luma size
uniform bool resample;   // output size differs from the source
uniform bool packed;     // 4 samples per output texel (else 1)
uniform float texW;
uniform mat3 inv;        // R'G'B' (as uploaded) → Y'CbCr in 8-bit code units / 255
uniform vec3 off;
out vec4 o;

vec3 fetch(ivec2 c) { return texelFetch(src, clamp(c, ivec2(0), ivec2(srcSize) - 1), 0).rgb; }

// Catmull-Rom via 9 bilinear taps. The upload is an affine function of Y'CbCr, so filtering the
// uploaded R'G'B' and converting afterwards equals filtering Y'CbCr directly.
vec3 bicubic(vec2 pos) {
  vec2 p1 = floor(pos - 0.5) + 0.5;
  vec2 f = pos - p1;
  vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
  vec2 w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
  vec2 w2 = f * (0.5 + f * (2.0 - 1.5 * f));
  vec2 w3 = f * f * (-0.5 + 0.5 * f);
  vec2 w12 = w1 + w2;
  vec2 t0 = (p1 - 1.0) / srcSize;
  vec2 t3 = (p1 + 2.0) / srcSize;
  vec2 t12 = (p1 + w2 / w12) / srcSize;
  vec3 r = vec3(0.0);
  r += texture(src, vec2(t0.x, t0.y)).rgb * w0.x * w0.y;
  r += texture(src, vec2(t12.x, t0.y)).rgb * w12.x * w0.y;
  r += texture(src, vec2(t3.x, t0.y)).rgb * w3.x * w0.y;
  r += texture(src, vec2(t0.x, t12.y)).rgb * w0.x * w12.y;
  r += texture(src, vec2(t12.x, t12.y)).rgb * w12.x * w12.y;
  r += texture(src, vec2(t3.x, t12.y)).rgb * w3.x * w12.y;
  r += texture(src, vec2(t0.x, t3.y)).rgb * w0.x * w3.y;
  r += texture(src, vec2(t12.x, t3.y)).rgb * w12.x * w3.y;
  r += texture(src, vec2(t3.x, t3.y)).rgb * w3.x * w3.y;
  return r;
}

float luma(float x, float y) {
  vec3 rgb = resample ? bicubic((vec2(x, y) + 0.5) * srcSize / dstY) : fetch(ivec2(x, y));
  return (inv * rgb + off).x;
}

// One 4:2:0 chroma sample: the 2×2 block of output pixels it covers.
vec2 chroma(float cx, float cy) {
  vec3 rgb;
  if (resample) rgb = bicubic((vec2(cx, cy) * 2.0 + 1.0) * srcSize / dstY);
  else {
    ivec2 b = ivec2(int(cx), int(cy)) * 2;
    rgb = (fetch(b) + fetch(b + ivec2(1, 0)) + fetch(b + ivec2(0, 1)) + fetch(b + ivec2(1, 1))) * 0.25;
  }
  return (inv * rgb + off).yz;
}

float outSample(uint idx) {
  // idx = byte index into [Y | U | V]; integer maths keeps row/column exact at any size.
  uint W = uint(dstY.x);
  uint H = uint(dstY.y);
  uint ySize = W * H;
  if (idx < ySize) {
    uint y = idx / W;
    return clamp(luma(float(idx - y * W), float(y)), 0.0, 1.0);
  }
  uint l = idx - ySize;
  uint cw = W / 2u;
  uint cP = cw * (H / 2u);
  bool isV = l >= cP;
  if (isV) l -= cP;
  uint cy = l / cw;
  vec2 uv = chroma(float(l - cy * cw), float(cy));
  return clamp(isV ? uv.y : uv.x, 0.0, 1.0);
}

void main() {
  uint per = packed ? 4u : 1u;
  uint idx = (uint(gl_FragCoord.y) * uint(texW) + uint(gl_FragCoord.x)) * per;
  if (packed) o = vec4(outSample(idx), outSample(idx + 1u), outSample(idx + 2u), outSample(idx + 3u));
  else o = vec4(outSample(idx), 0.0, 0.0, 1.0);
}`;

/** Kr/Kb for a matrix, defaulting the way browsers do (BT.601 for SD, BT.709 otherwise). */
function coefficients(matrix: string | null | undefined, height: number): [number, number] {
  const m = matrix ?? (height < 720 ? 'smpte170m' : 'bt709');
  if (m === 'bt2020-ncl') return [0.2627, 0.0593];
  if (m === 'bt470bg' || m === 'smpte170m') return [0.299, 0.114];
  return [0.2126, 0.0722];
}

/** Solve a small dense linear system (Gaussian elimination with partial pivoting). */
function solve(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const k = M[r][c] / M[c][c];
      for (let j = c; j <= n; j++) M[r][j] -= k * M[c][j];
    }
  }
  return M.map((row, i) => row[n] / row[i]);
}

function invert3(m: number[][]): number[][] | null {
  const [[a, b, c], [d, e, f], [g, h, i]] = m;
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  if (Math.abs(det) < 1e-9) return null;
  const k = 1 / det;
  return [
    [(e * i - f * h) * k, (c * h - b * i) * k, (b * f - c * e) * k],
    [(f * g - d * i) * k, (a * i - c * g) * k, (c * d - a * f) * k],
    [(d * h - e * g) * k, (b * g - a * h) * k, (a * e - b * d) * k],
  ];
}

export interface Calibration {
  /** Largest error of the affine model on the test colours, in 8-bit code values. */
  residual: number;
  /** Texture precision used for the upload. */
  precision: 'half-float' | '8-bit';
}

export class OpaqueFrameReader {
  private gl: WebGL2RenderingContext;
  private tex: WebGLTexture;
  private internal: number;
  private type: number;
  private packed: boolean;
  private texW: number;
  private rows: number;
  private raw: Uint8Array<ArrayBuffer>;
  private uInv: WebGLUniformLocation | null;
  private uOff: WebGLUniformLocation | null;
  /** Output I420 planes (8-bit), tightly packed: Y (W×H), U, V (W/2 × H/2). */
  readonly out: Uint8Array<ArrayBuffer>;
  readonly layout: PlaneLayout[];
  calibration: Calibration | null = null;

  /**
   * Build a reader and measure this browser's upload conversion for frames described by `frameCs`
   * (the decoded frames' own colorSpace, exactly as the decoder reports it). Returns null when the
   * browser can't upload frames without colour-managing them.
   */
  static create(frameCs: VideoColorSpaceInit, bits: number, sw: number, sh: number, W: number, H: number): OpaqueFrameReader | null {
    if (typeof WebGL2RenderingContext === 'undefined' || typeof VideoFrame === 'undefined') return null;
    try {
      const r = new OpaqueFrameReader(sw, sh, W, H);
      if (r.calibrate(frameCs, bits)) return r;
      r.dispose();
    } catch (e) {
      console.warn('[ziticap] GPU frame reader unavailable:', e);
    }
    return null;
  }

  private constructor(
    private sw: number,
    private sh: number,
    readonly W: number,
    readonly H: number,
  ) {
    const total = W * H * 1.5;
    this.packed = W % 8 === 0;
    const per = this.packed ? 4 : 1;
    this.texW = this.packed ? W / 4 : Math.min(W, 4096);
    this.rows = Math.ceil(total / per / this.texW);
    const canvas: OffscreenCanvas | HTMLCanvasElement =
      typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(this.texW, this.rows) : Object.assign(document.createElement('canvas'), { width: this.texW, height: this.rows });
    const gl = canvas.getContext('webgl2', { antialias: false, premultipliedAlpha: false, preserveDrawingBuffer: true }) as WebGL2RenderingContext | null;
    if (!gl) throw new Error('WebGL2 unavailable');
    this.gl = gl;
    const max = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
    if (sw > max || sh > max || this.texW > max || this.rows > max) throw new Error('Frame too large for this GPU');

    const compile = (type: number, src: string) => {
      const x = gl.createShader(type)!;
      gl.shaderSource(x, src);
      gl.compileShader(x);
      if (!gl.getShaderParameter(x, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(x) ?? 'shader');
      return x;
    };
    const prog = gl.createProgram()!;
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) ?? 'link');
    gl.useProgram(prog);
    const vb = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vb);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'p');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

    this.tex = gl.createTexture()!;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    // The whole point: no colour management on upload. Only the YUV→RGB matrix remains.
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
    // Half-float keeps ~11 bits per channel (10-bit HDR survives the round trip); 8-bit is the fallback.
    const canReadFloat = !!gl.getExtension('EXT_color_buffer_float');
    this.internal = canReadFloat ? gl.RGBA16F : gl.RGBA8;
    this.type = canReadFloat ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE;

    const u = (n: string) => gl.getUniformLocation(prog, n);
    gl.uniform1i(u('src'), 0);
    gl.uniform2f(u('srcSize'), sw, sh);
    gl.uniform2f(u('dstY'), W, H);
    gl.uniform1i(u('resample'), sw !== W || sh !== H ? 1 : 0);
    gl.uniform1i(u('packed'), this.packed ? 1 : 0);
    gl.uniform1f(u('texW'), this.texW);
    this.uInv = u('inv');
    this.uOff = u('off');
    gl.viewport(0, 0, this.texW, this.rows);

    this.raw = new Uint8Array(this.texW * this.rows * 4);
    this.out = this.packed ? new Uint8Array(this.raw.buffer, 0, total) : new Uint8Array(total);
    this.layout = [
      { offset: 0, stride: W },
      { offset: W * H, stride: W / 2 },
      { offset: W * H + (W / 2) * (H / 2), stride: W / 2 },
    ];
  }

  private upload(frame: VideoFrame) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, this.internal, gl.RGBA, this.type, frame);
  }

  /** Read back uploaded texels (normalised 0–1) at the given pixel positions. */
  private readTexels(points: [number, number][]): number[][] {
    const gl = this.gl;
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.tex, 0);
    try {
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('framebuffer incomplete');
      return points.map(([x, y]) => {
        if (this.type === gl.HALF_FLOAT) {
          const px = new Float32Array(4);
          gl.readPixels(x, y, 1, 1, gl.RGBA, gl.FLOAT, px);
          return [px[0], px[1], px[2]];
        }
        const px = new Uint8Array(4);
        gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
        return [px[0] / 255, px[1] / 255, px[2] / 255];
      });
    } finally {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.deleteFramebuffer(fb);
    }
  }

  /**
   * Upload test colours carrying the video's colour space, fit R′G′B′ = M·Y′CbCr + c, and check the
   * fit is exact. Tone mapping or gamut conversion is non-linear in these values and fails the check.
   */
  private calibrate(frameCs: VideoColorSpaceInit, bits: number): boolean {
    const [kr, kb] = coefficients(frameCs.matrix, Math.min(this.sw, this.sh));
    const kg = 1 - kr - kb;
    const full = !!frameCs.fullRange;
    // In-gamut test colours (R′G′B′ 0–1): greys, primaries, secondaries and everyday tones.
    const rgb: [number, number, number][] = [
      [0.1, 0.1, 0.1], [0.5, 0.5, 0.5], [0.9, 0.9, 0.9], [0.85, 0.2, 0.2], [0.2, 0.8, 0.25], [0.2, 0.25, 0.85],
      [0.8, 0.8, 0.2], [0.2, 0.75, 0.8], [0.8, 0.2, 0.75], [0.85, 0.6, 0.45], [0.3, 0.45, 0.2], [0.15, 0.15, 0.22],
      [0.45, 0.3, 0.6], [0.9, 0.75, 0.5], [0.12, 0.3, 0.5], [0.6, 0.15, 0.1],
    ];
    const toYuv8 = ([r, g, b]: number[]) => {
      const y = kr * r + kg * g + kb * b;
      const cb = (b - y) / (2 * (1 - kb));
      const cr = (r - y) / (2 * (1 - kr));
      return full ? [y * 255, cb * 255 + 128, cr * 255 + 128] : [16 + 219 * y, 128 + 224 * cb, 128 + 224 * cr];
    };

    // 64×64 frame: a 4×4 grid of 16×16 patches (chroma is uniform inside each patch).
    const N = 64, P = 16;
    const attempt = (depth: number) => {
      const scale = 1 << (depth - 8);
      const codes = rgb.map((c) => toYuv8(c).map((v) => Math.round(v * scale)));
      const n = N * N, cn = n / 4;
      const buf = depth > 8 ? new Uint16Array(n + 2 * cn) : new Uint8Array(n + 2 * cn);
      codes.forEach(([Y, U, V], k) => {
        const px = (k % 4) * P, py = Math.floor(k / 4) * P;
        for (let y = py; y < py + P; y++) buf.fill(Y, y * N + px, y * N + px + P);
        for (let y = py / 2; y < (py + P) / 2; y++) {
          buf.fill(U, n + y * (N / 2) + px / 2, n + y * (N / 2) + (px + P) / 2);
          buf.fill(V, n + cn + y * (N / 2) + px / 2, n + cn + y * (N / 2) + (px + P) / 2);
        }
      });
      const frame = new VideoFrame(buf, { format: (depth > 8 ? 'I420P10' : 'I420') as VideoPixelFormat, codedWidth: N, codedHeight: N, timestamp: 0, colorSpace: frameCs });
      try {
        this.upload(frame);
      } finally {
        frame.close();
      }
      const got = this.readTexels(codes.map((_, k) => [(k % 4) * P + P / 2, Math.floor(k / 4) * P + P / 2]));
      return { yuv: codes.map((c) => c.map((v) => v / scale / 255)), got };
    };
    let sample: { yuv: number[][]; got: number[][] };
    try {
      sample = attempt(bits > 8 ? 10 : 8);
    } catch {
      sample = attempt(8); // e.g. no 10-bit VideoFrame construction on this browser
    }

    // Least-squares affine fit per output channel: rgb[ch] = a·y + b·u + c·v + d
    const M: number[][] = [];
    const c: number[] = [];
    for (let ch = 0; ch < 3; ch++) {
      const AtA = [0, 1, 2, 3].map(() => [0, 0, 0, 0]);
      const Atb = [0, 0, 0, 0];
      sample.yuv.forEach((v, k) => {
        const row = [v[0], v[1], v[2], 1];
        for (let i = 0; i < 4; i++) {
          Atb[i] += row[i] * sample.got[k][ch];
          for (let j = 0; j < 4; j++) AtA[i][j] += row[i] * row[j];
        }
      });
      const x = solve(AtA, Atb);
      if (!x) return false;
      M.push(x.slice(0, 3));
      c.push(x[3]);
    }
    let residual = 0;
    sample.yuv.forEach((v, k) => {
      for (let ch = 0; ch < 3; ch++) {
        const pred = M[ch][0] * v[0] + M[ch][1] * v[1] + M[ch][2] * v[2] + c[ch];
        residual = Math.max(residual, Math.abs(pred - sample.got[k][ch]) * 255);
      }
    });
    // Sanity: the measured matrix must look like a Y′CbCr→R′G′B′ matrix for this colour space
    // (a browser using slightly different coefficients is fine; a different conversion is not).
    const s = full ? 1 : 255 / 219;
    const sc = full ? 1 : 255 / 224;
    const theory = [
      [s, 0, 2 * (1 - kr) * sc],
      [s, (-2 * (1 - kb) * kb * sc) / kg, (-2 * (1 - kr) * kr * sc) / kg],
      [s, 2 * (1 - kb) * sc, 0],
    ];
    const drift = Math.max(...M.flatMap((row, i) => row.map((v, j) => Math.abs(v - theory[i][j]))));
    const precision = this.type === this.gl.HALF_FLOAT ? 'half-float' : '8-bit';
    const limit = precision === 'half-float' ? 1.5 : 2.5;
    console.info(`[ziticap] GPU frame reader calibration: residual ${residual.toFixed(2)} levels, matrix drift ${drift.toFixed(3)}, ${precision}`);
    if (residual > limit || drift > 0.25) return false;
    const Minv = invert3(M);
    if (!Minv) return false;
    const off = Minv.map((row) => -(row[0] * c[0] + row[1] * c[1] + row[2] * c[2]));
    const gl = this.gl;
    // GLSL mat3 is column-major.
    gl.uniformMatrix3fv(this.uInv, false, new Float32Array([Minv[0][0], Minv[1][0], Minv[2][0], Minv[0][1], Minv[1][1], Minv[2][1], Minv[0][2], Minv[1][2], Minv[2][2]]));
    gl.uniform3f(this.uOff, off[0], off[1], off[2]);
    this.calibration = { residual, precision };
    return true;
  }

  /** Convert one decoded frame. Returns the 8-bit I420 output (this.out, reused between calls). */
  async scale(sample: { toVideoFrame(): VideoFrame }): Promise<Uint8Array<ArrayBuffer>> {
    const frame = sample.toVideoFrame();
    try {
      this.upload(frame);
    } finally {
      frame.close();
    }
    const gl = this.gl;
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.readPixels(0, 0, this.texW, this.rows, gl.RGBA, gl.UNSIGNED_BYTE, this.raw);
    if (!this.packed) for (let i = 0; i < this.out.length; i++) this.out[i] = this.raw[i * 4];
    return this.out;
  }

  dispose() {
    this.gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}

/** True when the tags describe HDR or wide-gamut material that's normally stored at 10 bits or more. */
export function likelyHighBitDepth(cs: ColorTags, hdr: boolean): boolean {
  return hdr || cs.transfer === 'hlg' || cs.transfer === 'pq' || cs.primaries === 'bt2020';
}
