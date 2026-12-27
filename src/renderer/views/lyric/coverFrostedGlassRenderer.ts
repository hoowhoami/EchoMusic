/**
 * 封面压花磨砂玻璃渲染器（WebGL1）。
 *
 * 材质算法移植自 wired-frosted-glass 课程（https://shader02.hkz404.com/lessons/wired-frosted-glass/）：
 * - 1024² 周期 Smooth Voronoi 凸包 + Value Noise 高度场烘焙法线/高度/曲率贴图；
 * - 双尺度旋转叠加法线、折射与 RGB 色散、模糊金字塔透射 + 黄金角圆盘散射、浮雕焦散与色调；
 * - 固定世界空间灯光与相机的双瓣 GGX 微表面高光（Fresnel + 宽柔光晕/锐利颗粒闪点）。
 *
 * 按封面场景裁剪：不含夹丝网、不含雨滴、不做背景/光学深度计算，磨砂程度为统一档位。
 */

export interface CoverFrostedGlassParams {
  /** 均匀磨砂模糊档位（0~1，对应模糊金字塔插值位置，不读取任何深度）。 */
  frost: number;
  /** 压花凹凸强度（对应 uBumpStrength）。 */
  bumpStrength: number;
  /** 压花密度（对应 uPebbleScale，按封面物理尺寸标定）。 */
  pebbleScale: number;
  /** 凹凸折射强度（对应 uRefract）。 */
  refract: number;
  /** 光源高光强度（对应 uGlare）。 */
  glare: number;
}

/** 固定材质参数（已按封面实机调试定稿）：无磨砂雾度、保留压花折射色散与浮雕质感。 */
export const COVER_FROSTED_GLASS_DEFAULTS: CoverFrostedGlassParams = {
  frost: 0,
  bumpStrength: 0.12,
  pebbleScale: 2,
  refract: 0.08,
  glare: 0.08,
};

/** 倾角对玻璃高光的放大倍率（不改变 DOM 封面自身倾角，只放大光照响应）。 */
export const COVER_GLASS_TILT_SCALE = 1.9;

/** 鼠标移入/移出封面时光源高光（glare）线性淡入淡出时长（ms）。 */
export const COVER_GLARE_FADE_MS = 300;

/** 封面画布最长边像素上限：压花细节足够清晰，同时限制视频封面逐帧上传与金字塔开销。 */
export const COVER_GLASS_MAX_SIZE = 512;

/** 与课程一致的相机、固定光源与可视平面尺度（fov 44°、相机距离 2.35）。 */
const COVER_PLANE_HEIGHT = 1.9;

export interface CoverBasis {
  tangent: [number, number, number];
  bitangent: [number, number, number];
  normal: [number, number, number];
}

const IDENTITY_BASIS: CoverBasis = {
  tangent: [1, 0, 0],
  bitangent: [0, 1, 0],
  normal: [0, 0, 1],
};

function normalize3(x: number, y: number, z: number): [number, number, number] {
  const len = Math.hypot(x, y, z);
  if (!(len > 1e-8)) return [0, 0, 0];
  return [x / len, y / len, z / len];
}

/**
 * 从封面表面实际显示的 computed transform 提取右手系基底（x 右、y 上、z 朝向观察者），
 * 让玻璃着色器的法线、世界坐标与 CSS 3D 倾斜的当前帧姿态完全一致，而不是只跟随目标角度。
 */
export function coverGlassBasisFromTransform(transform: string): CoverBasis {
  const value = transform.trim();
  if (!value || value === 'none') return IDENTITY_BASIS;
  const match = value.match(/^matrix(3d)?\(([^)]+)\)$/);
  if (!match) return IDENTITY_BASIS;
  const parts = match[2].split(',').map((item) => Number.parseFloat(item.trim()));
  if (parts.some((num) => !Number.isFinite(num))) return IDENTITY_BASIS;

  if (match[1]) {
    if (parts.length < 12) return IDENTITY_BASIS;
    // CSS 矩阵为列主序且 y 轴向下；映射到 y 向上的数学坐标系 W(v) = (x, -y, z)。
    // vUv.y 增大的方向对应 CSS 局部 -y，因此第二基向量取 -col1 后再经 W 映射。
    const ux = parts[0];
    const uy = -parts[1];
    const uz = parts[2];
    const vx = -parts[4];
    const vy = parts[5];
    const vz = -parts[6];
    const t = normalize3(ux, uy, uz);
    const b = normalize3(vx, vy, vz);
    if (t[0] === 0 && t[1] === 0 && t[2] === 0) return IDENTITY_BASIS;
    const n = normalize3(
      t[1] * b[2] - t[2] * b[1],
      t[2] * b[0] - t[0] * b[2],
      t[0] * b[1] - t[1] * b[0],
    );
    return { tangent: t, bitangent: b, normal: n };
  }
  if (parts.length < 6) return IDENTITY_BASIS;
  const tx = normalize3(parts[0], -parts[1], 0);
  const ty = normalize3(-parts[2], parts[3], 0);
  const n = normalize3(
    tx[1] * ty[2] - tx[2] * ty[1],
    tx[2] * ty[0] - tx[0] * ty[2],
    tx[0] * ty[1] - tx[1] * ty[0],
  );
  return { tangent: tx, bitangent: ty, normal: n };
}

/** 按倍率缩放倾角姿态：只放大光照响应（高光与法线朝向），不改变 DOM 几何。 */
export function scaleCoverGlassTilt(basis: CoverBasis, tiltScale: number): CoverBasis {
  if (!Number.isFinite(tiltScale) || tiltScale === 1) return basis;
  const scale = Math.max(0, Math.min(3, tiltScale));
  const limit = 1.15; // 限制在约 ±66°，避开 ±90° 万向锁奇异点
  const clampAngle = (value: number) => Math.max(-limit, Math.min(limit, value));
  const rx = clampAngle(Math.atan2(basis.normal[1], basis.normal[2]) * scale);
  const ry = clampAngle(Math.asin(Math.max(-1, Math.min(1, basis.normal[0]))) * scale);
  const sa = Math.sin(rx);
  const ca = Math.cos(rx);
  const sb = Math.sin(ry);
  const cb = Math.cos(ry);
  const tangent = normalize3(cb, -sa * sb, -ca * sb);
  const bitangent = normalize3(0, ca, -sa);
  const normal = normalize3(
    tangent[1] * bitangent[2] - tangent[2] * bitangent[1],
    tangent[2] * bitangent[0] - tangent[0] * bitangent[2],
    tangent[0] * bitangent[1] - tangent[1] * bitangent[0],
  );
  return { tangent, bitangent, normal };
}

/** 计算画布后备尺寸：保留宽高比，最长边不超过材质上限。 */
export function coverGlassRenderSize(width: number, height: number, dpr = 1) {
  const safeWidth = Math.max(1, width * Math.max(0.1, dpr));
  const safeHeight = Math.max(1, height * Math.max(0.1, dpr));
  const ratio = Math.min(1, COVER_GLASS_MAX_SIZE / Math.max(safeWidth, safeHeight));
  return {
    width: Math.max(16, Math.round(safeWidth * ratio)),
    height: Math.max(16, Math.round(safeHeight * ratio)),
  };
}

/** object-fit: cover 的 UV 缩放与偏移（纹理已垂直翻转，居中裁切不受翻转影响）。 */
export function coverGlassCropUv(
  sourceWidth: number,
  sourceHeight: number,
  targetWidth: number,
  targetHeight: number,
): [number, number, number, number] {
  const sw = Math.max(1, sourceWidth);
  const sh = Math.max(1, sourceHeight);
  const tw = Math.max(1, targetWidth);
  const th = Math.max(1, targetHeight);
  const sourceAspect = sw / sh;
  const targetAspect = tw / th;
  if (sourceAspect > targetAspect) {
    const scaleX = targetAspect / sourceAspect;
    return [scaleX, 1, (1 - scaleX) * 0.5, 0];
  }
  const scaleY = sourceAspect / targetAspect;
  return [1, scaleY, 0, (1 - scaleY) * 0.5];
}

const FULLSCREEN_VERTEX = `
attribute vec2 aPosition;
varying vec2 vUv;
void main() {
  vUv = aPosition * 0.5 + 0.5;
  gl_Position = vec4(aPosition, 0.0, 1.0);
}`;

const SCENE_FRAGMENT = `
precision highp float;
varying vec2 vUv;
uniform sampler2D tInput;
uniform vec4 uCrop;

vec3 srgbToLinear(vec3 c) {
  vec3 lo = c / 12.92;
  vec3 hi = pow(max((c + 0.055) / 1.055, vec3(0.0)), vec3(2.4));
  return mix(lo, hi, step(vec3(0.04045), c));
}

void main() {
  vec2 uv = clamp(vUv * uCrop.xy + uCrop.zw, vec2(0.0), vec2(1.0));
  gl_FragColor = vec4(srgbToLinear(texture2D(tInput, uv).rgb), 1.0);
}`;

// 课程 9 抽头模糊核（权重和为 1）。
const BLUR_FRAGMENT = `
precision highp float;
varying vec2 vUv;
uniform sampler2D tInput;
uniform vec2 uTexelSize;
uniform float uRadius;

void main() {
  vec2 d = uTexelSize * uRadius;
  vec4 c  = texture2D(tInput, vUv) * 0.20;
  c += texture2D(tInput, vUv + vec2( d.x,  0.0)) * 0.115;
  c += texture2D(tInput, vUv + vec2(-d.x,  0.0)) * 0.115;
  c += texture2D(tInput, vUv + vec2( 0.0,  d.y)) * 0.115;
  c += texture2D(tInput, vUv + vec2( 0.0, -d.y)) * 0.115;
  c += texture2D(tInput, vUv + vec2( d.x,  d.y) * 0.92) * 0.085;
  c += texture2D(tInput, vUv + vec2(-d.x,  d.y) * 0.92) * 0.085;
  c += texture2D(tInput, vUv + vec2( d.x, -d.y) * 0.92) * 0.085;
  c += texture2D(tInput, vUv + vec2(-d.x, -d.y) * 0.92) * 0.085;
  gl_FragColor = vec4(c.rgb, 1.0);
}`;

// 课程烘焙高度场 -> 法线/高度/曲率贴图（周期 1024 与 eps、scale 参数保持原样）。
const NORMAL_FRAGMENT = `
precision highp float;
varying vec2 vUv;

vec2 hash22Periodic(vec2 p, float period) {
  p = mod(p, period);
  vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.xx + p3.yz) * p3.zy);
}

float hash12Periodic(vec2 p, float period) {
  p = mod(p, period);
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float valueNoisePeriodic(vec2 uv, float period) {
  vec2 p = uv * period;
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);

  float a = hash12Periodic(i, period);
  float b = hash12Periodic(i + vec2(1.0, 0.0), period);
  float c = hash12Periodic(i + vec2(0.0, 1.0), period);
  float d = hash12Periodic(i + vec2(1.0, 1.0), period);
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

vec2 pebbleVoronoi(vec2 uv, float period, float smoothness) {
  vec2 p = uv * period;
  vec2 n = floor(p);
  vec2 f = fract(p);

  float smoothDist = 8.0;
  float f1 = 8.0;
  float f2 = 8.0;

  for (int j = -1; j <= 1; j++) {
    for (int i = -1; i <= 1; i++) {
      vec2 g = vec2(float(i), float(j));
      vec2 o = hash22Periodic(n + g, period);
      vec2 r = g + (0.16 + 0.68 * o) - f;
      float d = length(r);

      float h = clamp(0.5 + 0.5 * (smoothDist - d) / smoothness, 0.0, 1.0);
      smoothDist = mix(smoothDist, d, h) - smoothness * h * (1.0 - h);

      if (d < f1) {
        f2 = f1;
        f1 = d;
      } else if (d < f2) {
        f2 = d;
      }
    }
  }

  float dome = cos(clamp(smoothDist * 1.52, 0.0, 1.0) * 1.5707963);
  dome = dome * dome;
  float ridge = smoothstep(0.0, 0.38, clamp(f2 - f1, 0.0, 1.0));
  return vec2(dome, ridge);
}

float glassHeight(vec2 uv) {
  vec2 warp = vec2(
    valueNoisePeriodic(uv + vec2(0.17, 0.41), 10.0) - 0.5,
    valueNoisePeriodic(uv + vec2(0.63, 0.29), 10.0) - 0.5
  ) * 0.016;
  vec2 wuv = uv + warp;

  float macro = valueNoisePeriodic(uv, 6.0) * 0.16
              + valueNoisePeriodic(uv + vec2(0.31, 0.73), 12.0) * 0.11;

  vec2 p1 = pebbleVoronoi(wuv, 32.0, 0.25);
  float primaryPebble = p1.x * 0.52 + p1.y * 0.09;

  vec2 p2 = pebbleVoronoi(wuv + vec2(0.37, 0.19), 64.0, 0.28);
  float secondaryPebble = p2.x * 0.25;

  float fineRipple = valueNoisePeriodic(wuv + vec2(0.11, 0.83), 120.0) * 0.06;

  return macro + primaryPebble + secondaryPebble + fineRipple;
}

void main() {
  float eps = 1.5 / 1024.0;
  float hC = glassHeight(vUv);
  float hL = glassHeight(vUv - vec2(eps, 0.0));
  float hR = glassHeight(vUv + vec2(eps, 0.0));
  float hD = glassHeight(vUv - vec2(0.0, eps));
  float hU = glassHeight(vUv + vec2(0.0, eps));

  float scale = 0.0195;
  vec2 grad = vec2(hL - hR, hD - hU) / (2.0 * eps) * scale;
  vec3 n = normalize(vec3(grad, 1.0));

  float lap = (hC * 4.0 - hL - hR - hD - hU) * 16.0;
  float curv = clamp(0.5 + lap * 0.45, 0.0, 1.0);

  gl_FragColor = vec4(n.xy * 0.5 + 0.5, clamp(hC * 0.88, 0.0, 1.0), curv);
}`;

// 课程玻璃材质合成段：双尺度压花法线 + 折射色散 + 模糊金字塔透射 + 浮雕焦散 + 双瓣 GGX 高光。
// 已移除夹丝网、雨滴与场景深度读取，磨砂档位由 uFrost 统一给出。
const GLASS_FRAGMENT = `
precision highp float;

varying vec2 vUv;

uniform sampler2D tScene;
uniform sampler2D tBlur1;
uniform sampler2D tBlur2;
uniform sampler2D tBlur3;
uniform sampler2D tBlur4;
uniform sampler2D tGlassNormal;

uniform vec2 uResolution;
uniform float uAspect;
uniform vec3 uTangent;
uniform vec3 uBitangent;
uniform vec3 uNormal;

uniform float uFrost;
uniform float uBumpStrength;
uniform float uPebbleScale;
uniform float uRefract;
uniform float uGlare;

const float PI = 3.14159265359;
const float GOLDEN_ANGLE = 2.39996322973;

vec3 RRTAndODTFit(vec3 v) {
  vec3 a = v * (v + 0.0245786) - 0.000090537;
  vec3 b = v * (0.983729 * v + 0.4329510) + 0.238081;
  return a / b;
}

vec3 ACESFilmic(vec3 color, float exposure) {
  const mat3 ACESInputMat = mat3(
    vec3(0.59719, 0.07600, 0.02840),
    vec3(0.35458, 0.90834, 0.13383),
    vec3(0.04823, 0.01566, 0.83777)
  );
  const mat3 ACESOutputMat = mat3(
    vec3( 1.60475, -0.10208, -0.00327),
    vec3(-0.53108,  1.10813, -0.07276),
    vec3(-0.07367, -0.00605,  1.07602)
  );
  color *= exposure / 0.6;
  color = ACESInputMat * color;
  color = RRTAndODTFit(color);
  color = ACESOutputMat * color;
  return clamp(color, 0.0, 1.0);
}

vec3 linearToSRGB(vec3 c) {
  vec3 lo = c * 12.92;
  vec3 hi = 1.055 * pow(max(c, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055;
  return mix(lo, hi, step(vec3(0.0031308), c));
}

vec3 srgbToLinear(vec3 c) {
  vec3 lo = c / 12.92;
  vec3 hi = pow(max((c + 0.055) / 1.055, vec3(0.0)), vec3(2.4));
  return mix(lo, hi, step(vec3(0.04045), c));
}

vec4 finishColor(vec3 linearCol) {
  vec3 mapped = ACESFilmic(max(linearCol, vec3(0.0)), 1.08);
  return vec4(linearToSRGB(mapped), 1.0);
}

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float D_GGX(float ndh, float roughness) {
  float a = roughness * roughness;
  float a2 = a * a;
  float d = ndh * ndh * (a2 - 1.0) + 1.0;
  return a2 / (PI * d * d + 1e-5);
}

float G_SchlickGGX(float ndv, float roughness) {
  float r = roughness + 1.0;
  float k = (r * r) / 8.0;
  return ndv / (ndv * (1.0 - k) + k + 1e-5);
}

float F_Schlick(float cosTheta, float f0) {
  return f0 + (1.0 - f0) * pow(clamp(1.0 - cosTheta, 0.0, 1.0), 5.0);
}

vec3 samplePyramid(vec2 uv, float blurLevel) {
  vec2 cUv = clamp(uv, vec2(0.003), vec2(0.997));
  float b = clamp(blurLevel, 0.0, 1.0) * 4.0;
  if (b < 1.0) return mix(texture2D(tScene, cUv).rgb, texture2D(tBlur1, cUv).rgb, smoothstep(0.0, 1.0, b));
  if (b < 2.0) return mix(texture2D(tBlur1, cUv).rgb, texture2D(tBlur2, cUv).rgb, smoothstep(0.0, 1.0, b - 1.0));
  if (b < 3.0) return mix(texture2D(tBlur2, cUv).rgb, texture2D(tBlur3, cUv).rgb, smoothstep(0.0, 1.0, b - 2.0));
  return mix(texture2D(tBlur3, cUv).rgb, texture2D(tBlur4, cUv).rgb, smoothstep(0.0, 1.0, b - 3.0));
}

void main() {
  vec2 screenUv = vUv;
  float planeHeight = ${COVER_PLANE_HEIGHT.toFixed(2)};
  vec2 vPlanePos = vec2((vUv.x - 0.5) * planeHeight * uAspect, (vUv.y - 0.5) * planeHeight);
  vec3 T = normalize(uTangent);
  vec3 B = normalize(uBitangent);
  vec3 Np = normalize(uNormal);
  vec3 vWorldPos = T * vPlanePos.x + B * vPlanePos.y;

  vec2 glassCoord = vPlanePos * 0.52;
  float baseTile = 3.0 * uPebbleScale;
  vec2 pUv1 = glassCoord * baseTile;
  mat2 rot37 = mat2(0.8, -0.6, 0.6, 0.8);
  mat2 rot37T = mat2(0.8, 0.6, -0.6, 0.8);
  vec2 pUv2 = (rot37 * glassCoord) * (baseTile * 1.63) + vec2(0.37, 0.71);

  vec4 tex1 = texture2D(tGlassNormal, pUv1);
  vec4 tex2 = texture2D(tGlassNormal, pUv2);

  vec2 n1 = tex1.xy * 2.0 - 1.0;
  vec2 n2 = rot37T * (tex2.xy * 2.0 - 1.0);

  vec2 combinedN = (n1 * 0.78 + n2 * 0.42) * uBumpStrength;
  vec2 refractN  = (n1 * 0.88 + n2 * 0.34) * uBumpStrength;

  float pebbleHeight = tex1.b * 0.65 + tex2.b * 0.35;
  float pebbleCurv   = (tex1.a - 0.5) * 0.72 + (tex2.a - 0.5) * 0.38;

  vec3 nLocal = normalize(vec3(combinedN * 1.28, 1.0));
  vec3 N_world = normalize(T * nLocal.x + B * nLocal.y + Np * nLocal.z);

  vec2 refractBase = refractN * uRefract * vec2(1.0 / uAspect, 1.0);

  // 不做背景深度计算：磨砂程度直接取统一档位 uFrost。
  float effectiveFrost = clamp(uFrost, 0.0, 1.0);

  vec2 refractOffset = refractBase * (0.72 + 0.62 * effectiveFrost);
  float chromaSpread = 0.055;
  vec2 uvR = screenUv + refractOffset * (1.0 + chromaSpread);
  vec2 uvG = screenUv + refractOffset;
  vec2 uvB = screenUv + refractOffset * (1.0 - chromaSpread);

  float diskRadius = (0.0010 + 0.0115 * effectiveFrost) * (0.45 + 0.55 * min(1.0, effectiveFrost * 4.0));
  float rotJitter = hash12(gl_FragCoord.xy) * 6.2831853;

  vec3 transAcc = vec3(0.0);
  for (int i = 0; i < 8; i++) {
    float fi = float(i) + 0.5;
    float r = sqrt(fi / 8.0) * diskRadius;
    float ang = fi * GOLDEN_ANGLE + rotJitter;
    vec2 off = vec2(cos(ang), sin(ang)) * r * vec2(1.0 / uAspect, 1.0);
    vec3 s;
    s.r = samplePyramid(uvR + off, effectiveFrost).r;
    s.g = samplePyramid(uvG + off, effectiveFrost).g;
    s.b = samplePyramid(uvB + off, effectiveFrost).b;
    transAcc += s;
  }
  vec3 transmitted = srgbToLinear(transAcc * 0.125);

  vec3 wideScatter = srgbToLinear(texture2D(tBlur4, clamp(uvG, vec2(0.003), vec2(0.997))).rgb);
  transmitted += wideScatter * 0.075;

  float pebbleReliefAmt = uBumpStrength;
  float slopeMag = length(combinedN);
  float slopeTrans = 1.0 - clamp(slopeMag * 0.24 * pebbleReliefAmt, 0.0, 0.24);
  float lensCaustic = 1.0 + pebbleCurv * 0.28 * pebbleReliefAmt + (pebbleHeight - 0.5) * 0.14 * pebbleReliefAmt;
  float backRefractBevel = 1.0 + dot(refractN, vec2(-0.55, 0.55)) * 0.16 * pebbleReliefAmt;
  transmitted *= clamp(slopeTrans * lensCaustic * backRefractBevel, 0.68, 1.38);

  vec3 glassTint = mix(vec3(1.0), vec3(0.92, 0.99, 0.94), 0.42);
  transmitted *= glassTint;

  // 固定世界空间光源与相机（与课程一致）。
  vec3 V = normalize(vec3(0.0, 0.0, 2.35) - vWorldPos);
  vec3 L = normalize(vec3(-0.92, 0.96, 3.15) - vWorldPos);
  vec3 H = normalize(L + V);

  float planeAlign = max(dot(Np, H), 0.0);
  float litMask = smoothstep(0.84, 0.992, planeAlign);

  // 双瓣 GGX 微表面高光。
  float ndv = max(dot(N_world, V), 0.001);
  float ndl = max(dot(N_world, L), 0.0);
  float ndh = max(dot(N_world, H), 0.0);
  float vdh = max(dot(V, H), 0.0);
  float fresnel = F_Schlick(vdh, 0.045);

  float broadRough = 0.245;
  float D_broad = D_GGX(ndh, broadRough);
  float G_broad = G_SchlickGGX(ndv, broadRough) * G_SchlickGGX(ndl, broadRough);
  float specBroad = (D_broad * G_broad) / (4.0 * ndv * ndl + 0.08) * ndl;

  float crispRough = 0.132;
  float D_crisp = D_GGX(ndh, crispRough);
  float G_crisp = G_SchlickGGX(ndv, crispRough) * G_SchlickGGX(ndl, crispRough);
  float specCrisp = (D_crisp * G_crisp) / (4.0 * ndv * ndl + 0.06) * ndl;

  float grazingEdge = pow(clamp(1.0 - max(dot(N_world, V), 0.0), 0.0, 1.0), 3.6);
  vec3 rimGlint = vec3(0.042, 0.068, 0.050) * grazingEdge * uBumpStrength;

  vec3 glareTint = vec3(0.96, 0.99, 0.95);
  vec3 specular = glareTint * uGlare * (
      specBroad * (0.14 + 0.96 * litMask) * (0.55 + 3.2 * fresnel)
    + specCrisp * (0.04 + 0.34 * litMask) * (0.85 + 4.2 * fresnel)
  ) + rimGlint;

  float coreVeil = pow(litMask, 2.6) * uGlare * (0.035 + 0.045 * uFrost);
  vec3 finalColor = transmitted * (1.0 - clamp(coreVeil * 0.20, 0.0, 0.20))
                  + specular
                  + vec3(0.84, 0.90, 0.84) * coreVeil;

  float vig = 1.0 - smoothstep(0.36, 1.42, length(screenUv - 0.5));
  finalColor *= mix(0.84, 1.0, vig);

  gl_FragColor = finishColor(finalColor);
}`;

interface RenderTarget {
  fbo: WebGLFramebuffer;
  tex: WebGLTexture;
  w: number;
  h: number;
}

type ProgramInfo = {
  program: WebGLProgram;
  uniforms: Record<string, WebGLUniformLocation | null>;
};

const BLUR_UNIFORMS = ['tInput', 'uTexelSize', 'uRadius'];
const GLASS_UNIFORMS = [
  'tScene',
  'tBlur1',
  'tBlur2',
  'tBlur3',
  'tBlur4',
  'tGlassNormal',
  'uResolution',
  'uAspect',
  'uTangent',
  'uBitangent',
  'uNormal',
  'uFrost',
  'uBumpStrength',
  'uPebbleScale',
  'uRefract',
  'uGlare',
];

export class CoverFrostedGlassRenderer {
  private readonly gl: WebGLRenderingContext;
  private readonly programs: WebGLProgram[] = [];
  private readonly textures: WebGLTexture[] = [];
  private readonly framebuffers: WebGLFramebuffer[] = [];
  private quadBuffer: WebGLBuffer | null = null;
  private sceneProgram!: ProgramInfo;
  private blurProgram!: ProgramInfo;
  private glassProgram!: ProgramInfo;
  private sourceTexture!: WebGLTexture;
  private normalTexture!: WebGLTexture;
  private pyramid: {
    scene: RenderTarget;
    b1t: RenderTarget;
    b1: RenderTarget;
    b2t: RenderTarget;
    b2: RenderTarget;
    b3t: RenderTarget;
    b3: RenderTarget;
    b4t: RenderTarget;
    b4: RenderTarget;
  } | null = null;
  private coverCrop: [number, number, number, number] = [1, 1, 0, 0];
  private disposed = false;

  constructor(private readonly canvas: HTMLCanvasElement) {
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
      this.sceneProgram = this.createProgram(SCENE_FRAGMENT, ['tInput', 'uCrop']);
      this.blurProgram = this.createProgram(BLUR_FRAGMENT, BLUR_UNIFORMS);
      const normalProgram = this.createProgram(NORMAL_FRAGMENT, []);
      this.glassProgram = this.createProgram(GLASS_FRAGMENT, GLASS_UNIFORMS);

      this.quadBuffer = gl.createBuffer();
      if (!this.quadBuffer) throw new Error('Unable to allocate glass quad');
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
      gl.bufferData(
        gl.ARRAY_BUFFER,
        new Float32Array([-1, -1, 1, -1, 1, 1, -1, -1, 1, 1, -1, 1]),
        gl.STATIC_DRAW,
      );

      this.sourceTexture = this.createTexture(false);

      // 离线烘焙一次周期压花法线贴图（REPEAT + mipmap），随后只需采样。
      const normalTex = gl.createTexture();
      if (!normalTex) throw new Error('Unable to allocate normal texture');
      gl.bindTexture(gl.TEXTURE_2D, normalTex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1024, 1024, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      const bakeFbo = gl.createFramebuffer();
      if (!bakeFbo) throw new Error('Unable to allocate normal framebuffer');
      gl.bindFramebuffer(gl.FRAMEBUFFER, bakeFbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, normalTex, 0);
      gl.viewport(0, 0, 1024, 1024);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.BLEND);
      this.useProgram(normalProgram);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.deleteFramebuffer(bakeFbo);
      gl.bindTexture(gl.TEXTURE_2D, normalTex);
      gl.generateMipmap(gl.TEXTURE_2D);
      this.textures.push(normalTex);
      this.normalTexture = normalTex;

      this.resize(canvas.width || 256, canvas.height || 256);
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  private createProgram(fragmentSource: string, uniformNames: string[]): ProgramInfo {
    const gl = this.gl;
    const program = gl.createProgram();
    if (!program) throw new Error('Unable to allocate glass shader program');
    this.programs.push(program);
    const shaders: WebGLShader[] = [];
    try {
      for (const [type, source] of [
        [gl.VERTEX_SHADER, FULLSCREEN_VERTEX],
        [gl.FRAGMENT_SHADER, fragmentSource],
      ] as const) {
        const shader = gl.createShader(type);
        if (!shader) throw new Error('Unable to allocate glass shader');
        shaders.push(shader);
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
          throw new Error(gl.getShaderInfoLog(shader) || 'Glass shader compilation failed');
        }
        gl.attachShader(program, shader);
      }
      gl.bindAttribLocation(program, 0, 'aPosition');
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        throw new Error(gl.getProgramInfoLog(program) || 'Glass program link failed');
      }
      const uniforms: Record<string, WebGLUniformLocation | null> = {};
      for (const name of uniformNames) uniforms[name] = gl.getUniformLocation(program, name);
      return { program, uniforms };
    } finally {
      for (const shader of shaders) gl.deleteShader(shader);
    }
  }

  private createTexture(linearFilter: boolean) {
    const gl = this.gl;
    const texture = gl.createTexture();
    if (!texture) throw new Error('Unable to allocate glass texture');
    this.textures.push(texture);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, linearFilter ? gl.REPEAT : gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, linearFilter ? gl.REPEAT : gl.CLAMP_TO_EDGE);
    return texture;
  }

  private createTarget(width: number, height: number): RenderTarget {
    const gl = this.gl;
    const w = Math.max(2, Math.round(width));
    const h = Math.max(2, Math.round(height));
    const tex = gl.createTexture();
    const fbo = gl.createFramebuffer();
    if (!tex || !fbo) throw new Error('Unable to allocate glass render target');
    this.textures.push(tex);
    this.framebuffers.push(fbo);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { fbo, tex, w, h };
  }

  private destroyTargets() {
    const gl = this.gl;
    if (!this.pyramid) return;
    for (const target of Object.values(this.pyramid)) {
      const fboIndex = this.framebuffers.indexOf(target.fbo);
      if (fboIndex >= 0) this.framebuffers.splice(fboIndex, 1);
      const texIndex = this.textures.indexOf(target.tex);
      if (texIndex >= 0) this.textures.splice(texIndex, 1);
      gl.deleteFramebuffer(target.fbo);
      gl.deleteTexture(target.tex);
    }
    this.pyramid = null;
  }

  resize(width: number, height: number) {
    if (this.disposed) return;
    const w = Math.max(16, Math.round(width));
    const h = Math.max(16, Math.round(height));
    if (this.canvas.width !== w) this.canvas.width = w;
    if (this.canvas.height !== h) this.canvas.height = h;
    if (this.pyramid && this.pyramid.scene.w === w && this.pyramid.scene.h === h) return;
    this.destroyTargets();
    this.pyramid = {
      scene: this.createTarget(w, h),
      b1t: this.createTarget(w >> 1, h >> 1),
      b1: this.createTarget(w >> 1, h >> 1),
      b2t: this.createTarget(w >> 2, h >> 2),
      b2: this.createTarget(w >> 2, h >> 2),
      b3t: this.createTarget(w >> 3, h >> 3),
      b3: this.createTarget(w >> 3, h >> 3),
      b4t: this.createTarget(w >> 4, h >> 4),
      b4: this.createTarget(w >> 4, h >> 4),
    };
  }

  setCoverSource(source: TexImageSource, sourceWidth: number, sourceHeight: number) {
    if (this.disposed) return;
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.sourceTexture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    } finally {
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    }
    const target = this.pyramid?.scene;
    this.coverCrop = coverGlassCropUv(
      sourceWidth,
      sourceHeight,
      target?.w || this.canvas.width,
      target?.h || this.canvas.height,
    );
  }

  private useProgram(info: ProgramInfo) {
    const gl = this.gl;
    gl.useProgram(info.program);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  }

  private bindTexture(unit: number, texture: WebGLTexture, location: WebGLUniformLocation | null) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.uniform1i(location, unit);
  }

  private runBlur(
    input: { tex: WebGLTexture; w: number; h: number },
    output: RenderTarget,
    radius: number,
  ) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, output.fbo);
    gl.viewport(0, 0, output.w, output.h);
    this.useProgram(this.blurProgram);
    this.bindTexture(0, input.tex, this.blurProgram.uniforms.tInput);
    gl.uniform2f(this.blurProgram.uniforms.uTexelSize, 1 / input.w, 1 / input.h);
    gl.uniform1f(this.blurProgram.uniforms.uRadius, radius);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }

  draw(basis: CoverBasis, params: CoverFrostedGlassParams = COVER_FROSTED_GLASS_DEFAULTS) {
    const gl = this.gl;
    const pyramid = this.pyramid;
    if (this.disposed || !pyramid) return;

    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);

    // 1) 封面 -> 线性空间场景纹理（保持与课程的线性透射/高光叠加一致）。
    gl.bindFramebuffer(gl.FRAMEBUFFER, pyramid.scene.fbo);
    gl.viewport(0, 0, pyramid.scene.w, pyramid.scene.h);
    this.useProgram(this.sceneProgram);
    this.bindTexture(0, this.sourceTexture, this.sceneProgram.uniforms.tInput);
    gl.uniform4fv(this.sceneProgram.uniforms.uCrop, this.coverCrop);
    gl.drawArrays(gl.TRIANGLES, 0, 6);

    // 2) 四级模糊金字塔（与课程相同的双趟半径链）。
    this.runBlur(pyramid.scene, pyramid.b1t, 1.35);
    this.runBlur(pyramid.b1t, pyramid.b1, 2.1);
    this.runBlur(pyramid.b1, pyramid.b2t, 1.75);
    this.runBlur(pyramid.b2t, pyramid.b2, 2.75);
    this.runBlur(pyramid.b2, pyramid.b3t, 2.2);
    this.runBlur(pyramid.b3t, pyramid.b3, 3.2);
    this.runBlur(pyramid.b3, pyramid.b4t, 2.65);
    this.runBlur(pyramid.b4t, pyramid.b4, 3.85);

    // 3) 玻璃材质合成。
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    this.useProgram(this.glassProgram);
    const u = this.glassProgram.uniforms;
    this.bindTexture(0, pyramid.scene.tex, u.tScene);
    this.bindTexture(1, pyramid.b1.tex, u.tBlur1);
    this.bindTexture(2, pyramid.b2.tex, u.tBlur2);
    this.bindTexture(3, pyramid.b3.tex, u.tBlur3);
    this.bindTexture(4, pyramid.b4.tex, u.tBlur4);
    this.bindTexture(5, this.normalTexture, u.tGlassNormal);
    gl.uniform2f(u.uResolution, this.canvas.width, this.canvas.height);
    gl.uniform1f(u.uAspect, this.canvas.width / Math.max(1, this.canvas.height));
    gl.uniform3fv(u.uTangent, basis.tangent);
    gl.uniform3fv(u.uBitangent, basis.bitangent);
    gl.uniform3fv(u.uNormal, basis.normal);
    gl.uniform1f(u.uFrost, params.frost);
    gl.uniform1f(u.uBumpStrength, params.bumpStrength);
    gl.uniform1f(u.uPebbleScale, params.pebbleScale);
    gl.uniform1f(u.uRefract, params.refract);
    gl.uniform1f(u.uGlare, params.glare);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }

  dispose() {
    const gl = this.gl;
    this.destroyTargets();
    for (const program of this.programs) gl.deleteProgram(program);
    this.programs.length = 0;
    for (const texture of new Set(this.textures)) gl.deleteTexture(texture);
    this.textures.length = 0;
    for (const fbo of this.framebuffers) gl.deleteFramebuffer(fbo);
    this.framebuffers.length = 0;
    if (this.quadBuffer) gl.deleteBuffer(this.quadBuffer);
    this.quadBuffer = null;
    this.disposed = true;
  }
}
