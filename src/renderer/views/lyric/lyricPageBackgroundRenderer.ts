import type { LyricPageBackgroundStyle } from '../../../shared/lyricPageBackground';

/**
 * 播放页背影渲染器：在 WebGL1 上复刻 EchoMusicNext 的背景样式。
 *
 * 分工与 Qt 版一致：
 * - mesh / flow：先把封面压到 32×32，做「对比度 → 饱和度 → 对比度 → 亮度」分级，
 *   再做四轮可分离 5 抽头模糊；随后用 6×6 控制网格扭曲这张小图，flow 逐帧旋转缩放，
 *   mesh 保持静态。
 * - soft：128×128 分级 + 同样四轮模糊，静态放大并轻微推近。
 * - sand / aurora / water / galaxy / dunes：把封面拉伸到 64×64，仅用于取 tint / light，
 *   画面由片元着色器按 `background-landscape.frag` 的算法逐像素生成。
 *
 * 渲染分辨率按样式设上限（mesh/flow 192、soft 128、景观 640），与 Qt 版一致，
 * 低分辨率放大带来的柔化本身就是画面的一部分，也避免 4K 全屏时每帧填充过多像素。
 */

export type LyricPageBackgroundRenderStyle = Exclude<LyricPageBackgroundStyle, 'solid'>;

export const LYRIC_BACKGROUND_RENDER_LIMITS: Record<LyricPageBackgroundRenderStyle, number> = {
  mesh: 192,
  flow: 192,
  soft: 128,
  sand: 640,
  aurora: 640,
  water: 640,
  galaxy: 640,
  dunes: 640,
};

const MESH_SOURCE_SIZE = 32;
const SOFT_SOURCE_SIZE = 128;
const LANDSCAPE_SOURCE_SIZE = 64;

/** 计算画布后备存储尺寸：保留宽高比，只把最长边限制在样式上限内。 */
export function lyricPageBackgroundRenderSize(
  style: LyricPageBackgroundRenderStyle,
  width: number,
  height: number,
  dpr = 1,
) {
  const limit = LYRIC_BACKGROUND_RENDER_LIMITS[style];
  const ratio = Math.min(1, limit / Math.max(1, width * dpr, height * dpr));
  return {
    width: Math.max(1, Math.round(width * dpr * ratio)),
    height: Math.max(1, Math.round(height * dpr * ratio)),
  };
}

const FULLSCREEN_VERTEX = `
attribute vec2 aPosition;
varying vec2 vUv;
void main() {
  vUv = aPosition * 0.5 + 0.5;
  gl_Position = vec4(aPosition, 0.0, 1.0);
}`;

const MESH_VERTEX = `
attribute vec2 aPosition;
attribute vec2 aUv;
varying vec2 vUv;
void main() {
  vUv = aUv;
  gl_Position = vec4(aPosition, 0.0, 1.0);
}`;

const MESH_FRAGMENT = `
precision mediump float;
varying vec2 vUv;
uniform sampler2D uSource;
uniform vec4 uPose;
uniform float uDim;
void main() {
  vec2 p = vUv - 0.2;
  vec2 uv = vec2(uPose.x * p.x - uPose.y * p.y, uPose.y * p.x + uPose.x * p.y) + 0.5;
  // 镜像重复采样，不依赖纹理 wrap 模式，与 Qt 版一致。
  uv = 1.0 - abs(mod(uv, 2.0) - 1.0);
  vec4 art = texture2D(uSource, uv);
  float vignette = 1.0 - smoothstep(0.3, 0.8, distance(vUv, vec2(0.5)));
  art.rgb *= (0.6 + 0.4 * vignette) * uPose.z * uDim;
  gl_FragColor = vec4(art.rgb, 1.0);
}`;

const SOFT_FRAGMENT = `
precision mediump float;
varying vec2 vUv;
uniform sampler2D uSource;
uniform float uAspect;
uniform float uAlbumAspect;
vec2 crop(vec2 uv, float ratio) {
  return (uv - 0.5) * min(vec2(1.0), vec2(ratio, 1.0 / ratio)) + 0.5;
}
void main() {
  // WebGL 的 vUv.y 向上增大，Qt 纹理坐标向下增大；翻转后再套用 Qt 的推近取景。
  vec2 qtUv = vec2(vUv.x, 1.0 - vUv.y);
  vec2 coord = crop((qtUv - 0.5) / 1.5 + 0.5, uAspect / uAlbumAspect);
  vec3 color = texture2D(uSource, coord).rgb * 0.5;
  gl_FragColor = vec4(color, 1.0);
}`;

// 移植自 EchoMusicNext 的 background-landscape.frag（GLSL 440 → GLSL ES 1.00）。
const LANDSCAPE_FRAGMENT = `
precision highp float;
varying vec2 vUv;
uniform sampler2D uSource;
uniform float uTime;
uniform float uAspect;
uniform float uStyle;

float hash(vec2 p) {
  vec3 q = fract(p.xyx * vec3(.1031, .1030, .0973));
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}
float noise(vec2 p) {
  vec2 i = floor(p), u = fract(p);
  u *= u * (3.0 - 2.0 * u);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
             mix(hash(i + vec2(0.0, 1.0)), hash(i + 1.0), u.x), u.y);
}
float clouds(vec2 p) {
  float f = 0.0;
  float w = 0.55;
  for (int i = 0; i < 5; ++i) {
    f += w * noise(p);
    w *= .5;
    p = mat2(1.62, 1.26, -1.26, 1.62) * p + 8.3;
  }
  return f;
}
vec3 sand(vec2 p, float t, vec3 tint, vec3 light) {
  float angle = .36 + .29 * sin(t * .52);
  vec2 q = mat2(cos(angle), sin(angle), -sin(angle), cos(angle)) * (p - vec2(0.0, .5));
  float edge = q.y - .1 * sin(2.6 * q.x + t) - .12 * cos(t * .73);
  float wash = exp(-abs(edge) * (edge > 0.0 ? 21.0 : 3.0));
  float sheen = .52 + .48 * sin(1.75 * q.x + t * .77);
  vec3 silk = mix(vec3(.45, .42, .48), mix(tint, light, sheen), .55);
  float grains = .14 * pow(noise(p * 260.0), 5.0) + .04 * pow(noise(p * 151.0), 4.0);
  vec3 base = vec3(.065, .061, .074) + tint * (.08 + .16 * (1.0 - smoothstep(-.46, .18, edge)));
  return base + silk * wash * (.4 + .53 * sheen) + grains;
}
vec3 dunes(vec2 p, float t, vec3 tint, vec3 light) {
  vec3 color = vec3(.038, .024, .061) + .07 * tint;
  vec3 gold = mix(vec3(1.0, .67, .31), light, .45);
  for (int i = 0; i < 3; ++i) {
    float k = float(i);
    float x = p.x * (2.5 + .46 * k) + t * (.45 + k * .12) + k * 3.4;
    float ridge = .30 + .24 * k + .18 * sin(x) + .065 * sin(2.1 * x - t);
    float d = p.y - ridge;
    float streak = sin(115.0 * d + 3.0 * sin(1.6 * x + t) + 14.0 * sin(4.5 * d - x));
    vec3 silk = mix(tint, gold, .25 + .65 * smoothstep(-1.0, 1.0, sin(x))) * (.3 + .06 * streak);
    color += gold * .13 * exp(-abs(d) * 11.0);
    color = mix(color, .05 * tint + silk * exp(-max(0.0, d) * 11.0), smoothstep(-.005, .005, d));
    color += gold * (.46 * exp(-abs(d) * 125.0) + .19 * exp(-abs(d) * 32.0));
  }
  return color;
}
vec3 aurora(vec2 p, float t, vec3 tint) {
  vec3 color = vec3(.018, .044, .123) + .035 * tint;
  for (int i = 0; i < 2; ++i) {
    float k = float(i);
    float x = p.x + .16 * p.y + .08 * sin(p.y * 3.0 + t) + .07 * t + k * 1.5;
    float y = .59 + .20 * sin(3.8 * x + t * .36) + .06 * sin(8.7 * x - t * .52) - p.y;
    float folds = .5 + .35 * noise(vec2(x * 36.0, t * .6)) + .15 * noise(vec2(x * 135.0, t));
    vec3 hue = mix(vec3(.09, .97, .73), vec3(.48, .26, 1.0), smoothstep(.01, .34, y + k * .19));
    color += mix(hue, tint, .19) * folds * exp(-abs(y) * (y < 0.0 ? 24.0 : 5.0)) *
             (.6 + .4 * sin(x * 4.0 + t));
  }
  return color;
}
vec3 ripples(vec2 p, float t, vec3 tint, vec3 light) {
  vec2 q = p * vec2(4.0, 6.5);
  q += .55 * sin(q.yx * 1.6 + t) + .24 * sin(q * 2.8 - t * .7);
  float swell = .5 + .5 * sin(q.x * .82 + q.y + t);
  vec3 color = mix(vec3(.006, .07, .17), vec3(.01, .40, .47) + tint * .16, swell);
  float lines = 0.0;
  for (int i = 0; i < 3; ++i) {
    q = mat2(.82, .57, -.57, .82) * q;
    q += .55 * cos(q.yx * 1.85 + t + float(i));
    float d = abs(sin(q.x + t * .47) + .6 * sin(q.y - t * .83));
    lines += .33 * exp(-d * 7.0) + .37 * exp(-d * 32.0);
  }
  return color * (.88 - .34 * p.y) + mix(vec3(.41, .92, 1.0), light, .33) * lines * .48;
}
vec3 galaxy(vec2 p, float t, vec3 tint, vec3 light) {
  vec2 q = p + vec2(.023 * t, 0.0);
  float dust = clouds(q * 4.4 + vec2(0.0, .06 * t));
  float band = exp(-abs(p.y - .47 + p.x * .61 + .35 * (dust - .5)) * 6.0);
  float fog = clouds(q * 9.0 + dust * 2.0);
  vec3 color = vec3(.018, .026, .083) + tint * .034;
  color +=
    mix(vec3(.12, .21, .65), mix(vec3(.68, .21, .69), light, .34), smoothstep(.23, .76, dust)) *
    (dust * .44 + band * fog);
  color += vec3(.82, .68, 1.0) * band * smoothstep(.45, .85, fog) * .46;
  return color;
}
void main() {
  // WebGL 的 vUv.y 向上增大，Qt 纹理坐标向下增大；翻转后景观构图与 Qt 版同向。
  vec2 p = vec2((vUv.x - .5) * uAspect, 1.0 - vUv.y);
  vec3 tint = (texture2D(uSource, vec2(.28, .34)).rgb + texture2D(uSource, vec2(.68, .76)).rgb) * .5;
  vec3 light = texture2D(uSource, vec2(.52, .42)).rgb;
  float t = uTime * .34;
  vec3 color;
  if (uStyle < 0.5)
    color = sand(p, t, tint, light);
  else if (uStyle < 1.5)
    color = aurora(p, t, tint);
  else if (uStyle < 2.5)
    color = ripples(p, t, tint, light);
  else if (uStyle < 3.5)
    color = galaxy(p, t, tint, light);
  else
    color = dunes(p, t, tint, light);
  float shade = 1.0 - .36 * smoothstep(.30, .66, vUv.x) - .28 * smoothstep(.76, 1.0, p.y);
  gl_FragColor = vec4(color * shade, 1.0);
}`;

const LANDSCAPE_STYLES: readonly LyricPageBackgroundRenderStyle[] = [
  'sand',
  'aurora',
  'water',
  'galaxy',
  'dunes',
];
const MESH_SIDE = 6;
const MESH_DIVISIONS = 20;
const MESH_EDGE = (MESH_SIDE - 1) * MESH_DIVISIONS + 1;

function seedFromUrl(value: string) {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
  return hash >>> 0 || 1;
}

type MeshPoint = { x: number; y: number; ux: number; uy: number; vx: number; vy: number };

/** 移植自 BackgroundMesh.cpp 的确定性控制点生成，同一封面 URL 重建后完全一致。 */
function makeMeshPoints(seed: number): MeshPoint[] {
  let state = seed >>> 0;
  const random = () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return ((state & 0xffffff) / 0xffffff) * 2 - 1;
  };
  const step = 2 / (MESH_SIDE - 1);
  let points: MeshPoint[] = [];
  for (let y = 0; y < MESH_SIDE; y++) {
    for (let x = 0; x < MESH_SIDE; x++) {
      const point: MeshPoint = {
        x: -1 + x * step,
        y: -1 + y * step,
        ux: step,
        uy: 0,
        vx: 0,
        vy: step,
      };
      if (x && y && x !== MESH_SIDE - 1 && y !== MESH_SIDE - 1) {
        // 随机数调用顺序必须与 Qt 版一致，否则同一封面的网格形状会漂移。
        const dx = random();
        const dy = random();
        point.x += dx * (step * 0.45);
        point.y += dy * (step * 0.45);
        const a = random();
        const b = random();
        const uScale = step * (1 + random() * 0.2);
        const vScale = step * (1 + random() * 0.2);
        point.ux = Math.cos(a) * uScale;
        point.uy = Math.sin(a) * uScale;
        point.vx = -Math.sin(b) * vScale;
        point.vy = Math.cos(b) * vScale;
      }
      points.push(point);
    }
  }
  // 三轮加权平滑，只作用于内部点。
  for (let pass = 0; pass < 3; pass++) {
    const next = points.map((point) => ({ ...point }));
    for (let y = 1; y < MESH_SIDE - 1; y++) {
      for (let x = 1; x < MESH_SIDE - 1; x++) {
        let sx = 0;
        let sy = 0;
        for (let j = -1; j <= 1; j++) {
          for (let i = -1; i <= 1; i++) {
            const weight = (i === 0 ? 2 : 1) * (j === 0 ? 2 : 1);
            const source = points[(y + j) * MESH_SIDE + x + i];
            sx += source.x * weight;
            sy += source.y * weight;
          }
        }
        const target = next[y * MESH_SIDE + x];
        target.x = points[y * MESH_SIDE + x].x * 0.75 + sx / 64;
        target.y = points[y * MESH_SIDE + x].y * 0.75 + sy / 64;
      }
    }
    points = next;
  }
  return points;
}

function basis(t: number) {
  const t2 = t * t;
  const t3 = t2 * t;
  return [2 * t3 - 3 * t2 + 1, -2 * t3 + 3 * t2, t3 - 2 * t2 + t, t3 - t2];
}

function evaluateMesh(points: MeshPoint[], x: number, y: number, s: number, t: number) {
  const a = basis(s);
  const b = basis(t);
  let resultX = 0;
  let resultY = 0;
  const add = (valueX: number, valueY: number, weight: number) => {
    resultX += valueX * weight;
    resultY += valueY * weight;
  };
  for (let j = 0; j < 2; j++) {
    for (let i = 0; i < 2; i++) {
      const point = points[(y + j) * MESH_SIDE + x + i];
      add(point.x, point.y, a[i] * b[j]);
      add(point.ux, point.uy, a[i + 2] * b[j]);
      add(point.vx, point.vy, a[i] * b[j + 2]);
    }
  }
  return { x: resultX, y: resultY };
}

function clampByte(value: number) {
  return Math.max(0, Math.min(255, Math.round(value)));
}

/** mesh 分级：对比度 0.4 → 饱和度 3 → 对比度 1.7 → 亮度 0.75，与 Qt shader 一致。 */
function gradeMesh(data: Uint8ClampedArray) {
  for (let i = 0; i < data.length; i += 4) {
    const r = (data[i] - 128) * 0.4 + 128;
    const g = (data[i + 1] - 128) * 0.4 + 128;
    const b = (data[i + 2] - 128) * 0.4 + 128;
    const gray = 0.3 * r + 0.59 * g + 0.11 * b;
    data[i] = clampByte(((3 * r - 2 * gray - 128) * 1.7 + 128) * 0.75);
    data[i + 1] = clampByte(((3 * g - 2 * gray - 128) * 1.7 + 128) * 0.75);
    data[i + 2] = clampByte(((3 * b - 2 * gray - 128) * 1.7 + 128) * 0.75);
  }
}

/** soft 分级：亮度与颜色按 1.2 混合，稍增饱和度。 */
function gradeSoft(data: Uint8ClampedArray) {
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    data[i] = clampByte(luminance + (r - luminance) * 1.2);
    data[i + 1] = clampByte(luminance + (g - luminance) * 1.2);
    data[i + 2] = clampByte(luminance + (b - luminance) * 1.2);
  }
}

/** 可分离 5 抽头盒式模糊，四轮 = Qt 版 8 个 pass；边缘按像素中心 clamp。 */
function blurBox(data: Uint8ClampedArray, width: number, height: number, iterations: number) {
  const temp = new Uint8ClampedArray(data.length);
  const pass = (source: Uint8ClampedArray, target: Uint8ClampedArray, horizontal: boolean) => {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        let r = 0;
        let g = 0;
        let b = 0;
        for (let offset = -2; offset <= 2; offset++) {
          const sx = horizontal ? Math.max(0, Math.min(width - 1, x + offset)) : x;
          const sy = horizontal ? y : Math.max(0, Math.min(height - 1, y + offset));
          const index = (sy * width + sx) * 4;
          r += source[index];
          g += source[index + 1];
          b += source[index + 2];
        }
        const index = (y * width + x) * 4;
        target[index] = r / 5;
        target[index + 1] = g / 5;
        target[index + 2] = b / 5;
        target[index + 3] = 255;
      }
    }
  };
  for (let iteration = 0; iteration < iterations; iteration++) {
    pass(data, temp, true);
    pass(temp, data, false);
  }
}

function drawStretched(context: CanvasRenderingContext2D, image: HTMLImageElement, size: number) {
  context.drawImage(image, 0, 0, size, size);
}

export class LyricPageBackgroundRenderer {
  private readonly gl: WebGLRenderingContext;
  private readonly programs: WebGLProgram[] = [];
  private readonly textures: WebGLTexture[] = [];
  private quadBuffer: WebGLBuffer | null = null;
  private meshVertexBuffer: WebGLBuffer | null = null;
  private meshIndexBuffer: WebGLBuffer | null = null;
  private program!: WebGLProgram;
  private locations: Record<string, WebGLUniformLocation | null> = {};
  private texture: WebGLTexture | null = null;
  private coverAspect = 1;
  private disposed = false;
  private meshSeed = 1;
  private meshAspect = 1;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly style: LyricPageBackgroundRenderStyle,
  ) {
    const gl = canvas.getContext('webgl', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
      powerPreference: 'low-power',
    });
    if (!gl) throw new Error('WebGL is unavailable');
    this.gl = gl;
    try {
      const mesh = style === 'mesh' || style === 'flow';
      const fragment = style === 'soft' ? SOFT_FRAGMENT : mesh ? MESH_FRAGMENT : LANDSCAPE_FRAGMENT;
      this.program = this.createProgram(mesh ? MESH_VERTEX : FULLSCREEN_VERTEX, fragment);
      const uniformNames =
        style === 'soft'
          ? ['uSource', 'uAspect', 'uAlbumAspect']
          : mesh
            ? ['uSource', 'uPose', 'uDim']
            : ['uSource', 'uTime', 'uAspect', 'uStyle'];
      for (const name of uniformNames) {
        this.locations[name] = gl.getUniformLocation(this.program, name);
      }
      if (mesh) {
        this.meshVertexBuffer = gl.createBuffer();
        this.meshIndexBuffer = gl.createBuffer();
        if (!this.meshVertexBuffer || !this.meshIndexBuffer)
          throw new Error('Unable to allocate background mesh');
        const indices = new Uint16Array((MESH_EDGE - 1) * (MESH_EDGE - 1) * 6);
        let cursor = 0;
        for (let y = 0; y < MESH_EDGE - 1; y++) {
          for (let x = 0; x < MESH_EDGE - 1; x++) {
            const index = y * MESH_EDGE + x;
            indices[cursor++] = index;
            indices[cursor++] = index + 1;
            indices[cursor++] = index + MESH_EDGE;
            indices[cursor++] = index + MESH_EDGE;
            indices[cursor++] = index + 1;
            indices[cursor++] = index + MESH_EDGE + 1;
          }
        }
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.meshIndexBuffer);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
      } else {
        this.quadBuffer = gl.createBuffer();
        if (!this.quadBuffer) throw new Error('Unable to allocate background geometry');
        gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
        gl.bufferData(
          gl.ARRAY_BUFFER,
          new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
          gl.STATIC_DRAW,
        );
      }
      this.texture = this.createTexture();
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  private createProgram(vertexSource: string, fragmentSource: string) {
    const gl = this.gl;
    const program = gl.createProgram();
    if (!program) throw new Error('Unable to allocate background shader');
    this.programs.push(program);
    const shaders: WebGLShader[] = [];
    try {
      for (const [type, source] of [
        [gl.VERTEX_SHADER, vertexSource],
        [gl.FRAGMENT_SHADER, fragmentSource],
      ] as const) {
        const shader = gl.createShader(type);
        if (!shader) throw new Error('Unable to allocate background shader');
        shaders.push(shader);
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS))
          throw new Error(gl.getShaderInfoLog(shader) || 'Background shader compilation failed');
        gl.attachShader(program, shader);
      }
      gl.bindAttribLocation(program, 0, 'aPosition');
      if (this.style === 'mesh' || this.style === 'flow') gl.bindAttribLocation(program, 1, 'aUv');
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS))
        throw new Error(gl.getProgramInfoLog(program) || 'Background shader linking failed');
      return program;
    } finally {
      for (const shader of shaders) gl.deleteShader(shader);
    }
  }

  private createTexture() {
    const gl = this.gl;
    const texture = gl.createTexture();
    if (!texture) throw new Error('Unable to allocate background texture');
    this.textures.push(texture);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return texture;
  }

  resize(width: number, height: number) {
    if (this.disposed) return;
    const size = lyricPageBackgroundRenderSize(
      this.style,
      Math.max(1, width),
      Math.max(1, height),
      typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1,
    );
    if (this.canvas.width === size.width && this.canvas.height === size.height) return;
    this.canvas.width = size.width;
    this.canvas.height = size.height;
    this.gl.viewport(0, 0, size.width, size.height);
    this.rebuildMeshGeometry();
  }

  private rebuildMeshGeometry() {
    if (this.style !== 'mesh' && this.style !== 'flow') return;
    if (!this.meshVertexBuffer) return;
    const gl = this.gl;
    const aspect =
      this.canvas.width > 0 && this.canvas.height > 0 ? this.canvas.width / this.canvas.height : 1;
    this.meshAspect = aspect;
    const points = makeMeshPoints(this.meshSeed);
    const vertices = new Float32Array(MESH_EDGE * MESH_EDGE * 4);
    const minAspect = Math.min(1, aspect);
    const maxAspect = Math.max(1, aspect);
    for (let y = 0; y < MESH_EDGE; y++) {
      for (let x = 0; x < MESH_EDGE; x++) {
        const cx = Math.min(Math.floor(x / MESH_DIVISIONS), MESH_SIDE - 2);
        const cy = Math.min(Math.floor(y / MESH_DIVISIONS), MESH_SIDE - 2);
        const point = evaluateMesh(
          points,
          cx,
          cy,
          (x - cx * MESH_DIVISIONS) / MESH_DIVISIONS,
          (y - cy * MESH_DIVISIONS) / MESH_DIVISIONS,
        );
        const index = (y * MESH_EDGE + x) * 4;
        vertices[index] = point.x / minAspect;
        vertices[index + 1] = point.y * maxAspect;
        vertices[index + 2] = x / (MESH_EDGE - 1);
        vertices[index + 3] = 1 - y / (MESH_EDGE - 1);
      }
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, this.meshVertexBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);
  }

  setCover(image: HTMLImageElement, url: string) {
    if (this.disposed || !this.texture) return;
    const size =
      this.style === 'soft'
        ? SOFT_SOURCE_SIZE
        : this.style === 'mesh' || this.style === 'flow'
          ? MESH_SOURCE_SIZE
          : LANDSCAPE_SOURCE_SIZE;
    const source = document.createElement('canvas');
    source.width = size;
    source.height = size;
    const context = source.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('Unable to prepare background cover');
    try {
      drawStretched(context, image, size);
      const imageData = context.getImageData(0, 0, size, size);
      if (this.style === 'mesh' || this.style === 'flow') {
        gradeMesh(imageData.data);
        blurBox(imageData.data, size, size, 4);
      } else if (this.style === 'soft') {
        gradeSoft(imageData.data);
        blurBox(imageData.data, size, size, 4);
      }
      context.putImageData(imageData, 0, 0);
      const gl = this.gl;
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
      this.coverAspect =
        (image.naturalWidth || image.width || 1) / (image.naturalHeight || image.height || 1);
      this.meshSeed = seedFromUrl(url);
      this.rebuildMeshGeometry();
    } finally {
      source.width = source.height = 1;
    }
  }

  draw(seconds: number, pulse = 0) {
    if (this.disposed || !this.program || !this.texture) return;
    const gl = this.gl;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.useProgram(this.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.uniform1i(this.locations.uSource ?? null, 0);

    if (this.style === 'mesh' || this.style === 'flow') {
      gl.enableVertexAttribArray(0);
      gl.enableVertexAttribArray(1);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.meshVertexBuffer);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 16, 0);
      gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, 8);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.meshIndexBuffer);
      const angle = seconds * 0.8 + 2 * pulse;
      const scale = 1 - 2 * pulse;
      gl.uniform4f(
        this.locations.uPose ?? null,
        Math.cos(angle) * scale,
        Math.sin(angle) * scale,
        1 - pulse * 0.5,
        0,
      );
      gl.uniform1f(this.locations.uDim ?? null, this.style === 'mesh' ? 0.5 : 1);
      gl.drawElements(gl.TRIANGLES, (MESH_EDGE - 1) * (MESH_EDGE - 1) * 6, gl.UNSIGNED_SHORT, 0);
      return;
    }

    // 同一个 canvas 会跨样式复用 WebGL 上下文：mesh/flow 曾启用属性 1（aUv），
    // 切到只用一个属性的样式时必须显式关闭，否则残留的空属性槽会让 drawArrays
    // 报 INVALID_OPERATION，画面看起来就是纯黑。
    gl.disableVertexAttribArray(1);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    if (this.style === 'soft') {
      const aspect =
        this.canvas.width > 0 && this.canvas.height > 0
          ? this.canvas.width / this.canvas.height
          : 1;
      gl.uniform1f(this.locations.uAspect ?? null, aspect);
      gl.uniform1f(this.locations.uAlbumAspect ?? null, this.coverAspect || 1);
    } else {
      gl.uniform1f(
        this.locations.uAspect ?? null,
        this.canvas.width > 0 && this.canvas.height > 0
          ? this.canvas.width / this.canvas.height
          : 1,
      );
      gl.uniform1f(this.locations.uTime ?? null, seconds);
      gl.uniform1f(
        this.locations.uStyle ?? null,
        LANDSCAPE_STYLES.indexOf(this.style as LyricPageBackgroundRenderStyle),
      );
    }
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    const gl = this.gl;
    for (const texture of this.textures) gl.deleteTexture(texture);
    for (const program of this.programs) gl.deleteProgram(program);
    if (this.quadBuffer) gl.deleteBuffer(this.quadBuffer);
    if (this.meshVertexBuffer) gl.deleteBuffer(this.meshVertexBuffer);
    if (this.meshIndexBuffer) gl.deleteBuffer(this.meshIndexBuffer);
    this.textures.length = this.programs.length = 0;
    this.texture = null;
    this.quadBuffer = this.meshVertexBuffer = this.meshIndexBuffer = null;
    this.canvas.width = this.canvas.height = 1;
    // 不主动 loseContext：切换样式时同一个 canvas 要立刻用同一上下文重建管线，
    // 真正卸载后画布被移除，上下文随垃圾回收释放。
  }
}
