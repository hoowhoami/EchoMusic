const EXPORT_TARGET_HEIGHT = 2048;
const EXPORT_MAX_RATIO = 3;
const EXPORT_MAX_SIDE = 8192;
const EXPORT_MAX_PIXELS = 16 * 1024 * 1024;
const RESOURCE_TIMEOUT = 6000;

/**
 * 分享导出只固化会影响静态渲染的计算样式。
 * 全量遍历计算样式会给每个节点序列化数百个长属性，XML 体积与 CPU 随节点数线性放大；
 * 白名单覆盖盒模型、弹性/网格布局、字体文本、背景边框与 SVG 图标所需属性。
 */
const SHARE_STYLE_PROPERTIES = [
  // 盒模型与定位
  'display',
  'position',
  'top',
  'right',
  'bottom',
  'left',
  'inset-block-start',
  'inset-block-end',
  'inset-inline-start',
  'inset-inline-end',
  'z-index',
  'float',
  'clear',
  'box-sizing',
  'width',
  'height',
  'min-width',
  'min-height',
  'max-width',
  'max-height',
  'aspect-ratio',
  'block-size',
  'inline-size',
  'min-block-size',
  'min-inline-size',
  'max-block-size',
  'max-inline-size',
  'margin-top',
  'margin-right',
  'margin-bottom',
  'margin-left',
  'margin-block-start',
  'margin-block-end',
  'margin-inline-start',
  'margin-inline-end',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
  'padding-block-start',
  'padding-block-end',
  'padding-inline-start',
  'padding-inline-end',
  'border-top-width',
  'border-right-width',
  'border-bottom-width',
  'border-left-width',
  'border-top-style',
  'border-right-style',
  'border-bottom-style',
  'border-left-style',
  'border-top-color',
  'border-right-color',
  'border-bottom-color',
  'border-left-color',
  'border-top-left-radius',
  'border-top-right-radius',
  'border-bottom-right-radius',
  'border-bottom-left-radius',
  'outline-width',
  'outline-style',
  'outline-color',
  'outline-offset',
  'overflow-x',
  'overflow-y',
  'overflow-wrap',
  'word-break',
  'white-space',
  'text-overflow',
  // 弹性与网格布局
  'flex-direction',
  'flex-wrap',
  'flex-grow',
  'flex-shrink',
  'flex-basis',
  'justify-content',
  'justify-items',
  'justify-self',
  'align-items',
  'align-content',
  'align-self',
  'place-items',
  'place-content',
  'place-self',
  'gap',
  'row-gap',
  'column-gap',
  'grid-template-columns',
  'grid-template-rows',
  'grid-template-areas',
  'grid-auto-columns',
  'grid-auto-rows',
  'grid-auto-flow',
  'grid-column-start',
  'grid-column-end',
  'grid-row-start',
  'grid-row-end',
  'order',
  // 字体与文本
  'font-family',
  'font-size',
  'font-style',
  'font-weight',
  'font-variant',
  'font-variant-numeric',
  'font-stretch',
  'line-height',
  'letter-spacing',
  'word-spacing',
  'text-align',
  'text-transform',
  'text-decoration-line',
  'text-decoration-color',
  'text-decoration-style',
  'text-indent',
  'text-shadow',
  'vertical-align',
  'direction',
  'unicode-bidi',
  'tab-size',
  'color',
  // 背景与视觉效果
  'background-color',
  'background-image',
  'background-repeat',
  'background-position-x',
  'background-position-y',
  'background-size',
  'background-attachment',
  'background-clip',
  'background-origin',
  'background-blend-mode',
  'border-collapse',
  'border-spacing',
  'table-layout',
  'box-shadow',
  'opacity',
  'visibility',
  'transform',
  'transform-origin',
  'transform-style',
  'backface-visibility',
  'filter',
  'backdrop-filter',
  'mix-blend-mode',
  'isolation',
  'object-fit',
  'object-position',
  // SVG 图标
  'fill',
  'fill-opacity',
  'fill-rule',
  'stroke',
  'stroke-width',
  'stroke-opacity',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-dasharray',
  'stroke-dashoffset',
  'clip-path',
  'clip-rule',
  'paint-order',
  // 其他
  'content',
  'list-style-type',
  'list-style-position',
  'list-style-image',
];

const ALLOWED_RESOURCE_PROTOCOLS = new Set(['http:', 'https:', 'data:', 'blob:']);
/** 非白名单资源用透明占位替换，既保留布局又不把 file: 等地址写进导出 SVG。 */
const TRANSPARENT_IMAGE_DATA_URL =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';

/** 分享图片资源只允许常见网络/内联协议，避免 file: 等本地资源被带入导出。 */
export const isAllowedShareResourceUrl = (url: string) => {
  if (!url) return false;
  try {
    const base = typeof document !== 'undefined' ? document.baseURI : 'http://localhost/';
    return ALLOWED_RESOURCE_PROTOCOLS.has(new URL(url, base).protocol);
  } catch {
    return false;
  }
};

const resolveShareResourceUrl = (url: string) => {
  if (!url) return '';
  try {
    const base = typeof document !== 'undefined' ? document.baseURI : 'http://localhost/';
    return new URL(url, base).href;
  } catch {
    return '';
  }
};

/** 克隆节点不携带数字组件的影子树，改用其无障碍文本保留完整统计值。 */
export const prepareStatsClone = (root: HTMLElement) => {
  root.querySelectorAll<HTMLElement>('.rolling-number').forEach((element) => {
    element.textContent = element.querySelector('.sr-only')?.textContent || element.textContent;
  });
  root.querySelectorAll<HTMLImageElement>('img').forEach((image) => {
    image.loading = 'eager';
    image.decoding = 'sync';
  });
};

/** 离屏封面强制加载；清理超时与监听，避免失败资源挂住导出。 */
export const waitForStatsImages = async (root: HTMLElement) => {
  await Promise.all(
    Array.from(
      root.querySelectorAll('img'),
      (image) =>
        new Promise<void>((resolve) => {
          const timer = setTimeout(() => finish(), RESOURCE_TIMEOUT);
          const finish = () => {
            if (timer) clearTimeout(timer);
            image.removeEventListener('load', finish);
            image.removeEventListener('error', finish);
            if (image.naturalWidth > 0) {
              image.style.opacity = '1';
              // 克隆后的封面不再执行 Vue 的加载回调，需要主动隐藏加载占位层。
              image
                .closest('.cover-container')
                ?.querySelectorAll<HTMLElement>(':scope > div')
                .forEach((placeholder) => {
                  placeholder.style.display = 'none';
                });
            }
            resolve();
          };
          if (image.complete) return finish();
          image.addEventListener('load', finish);
          image.addEventListener('error', finish);
        }),
    ),
  );
};

const blobToDataUrl = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('无法读取分享图片资源'));
    reader.readAsDataURL(blob);
  });

/** 使用原生 fetch 获取分享资源，保持不发送 Referer 与超时中断语义。 */
const fetchShareResource = async (url: string): Promise<Blob> => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RESOURCE_TIMEOUT);
  try {
    const response = await fetch(resolveShareResourceUrl(url), {
      referrerPolicy: 'no-referrer',
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`无法访问分享图片资源（HTTP ${response.status}）`);
    const blob = await response.blob();
    if (!blob.size || !blob.type.startsWith('image/')) {
      throw new Error('无法内联分享图片资源');
    }
    return blob;
  } finally {
    clearTimeout(timer);
  }
};

const loadImage = (url: string) =>
  new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image();
    const timer = setTimeout(() => {
      image.onload = null;
      image.onerror = null;
      image.src = '';
      reject(new Error('分享图片渲染超时'));
    }, RESOURCE_TIMEOUT);
    image.onload = () => {
      clearTimeout(timer);
      image.onload = null;
      image.onerror = null;
      resolve(image);
    };
    image.onerror = () => {
      clearTimeout(timer);
      image.onload = null;
      image.onerror = null;
      reject(new Error('无法渲染分享图片'));
    };
    image.src = url;
  });

/** 将已加载封面直接转为 PNG；跨域画布受限时再用独立资源请求内联。 */
const readLoadedImage = (image: HTMLImageElement) => {
  if (!image.complete || !image.naturalWidth || !image.naturalHeight) return '';
  const canvas = document.createElement('canvas');
  const ratio = Math.min(1, 2048 / Math.max(image.naturalWidth, image.naturalHeight));
  canvas.width = Math.max(1, Math.round(image.naturalWidth * ratio));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * ratio));
  try {
    const context = canvas.getContext('2d');
    if (!context) return '';
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/png');
  } catch {
    return '';
  } finally {
    canvas.width = canvas.height = 0;
  }
};

/** 固化计算样式与资源，生成不依赖页面样式表、视口或屏幕缩放的 PNG。 */
export const rasterizeStatsStage = async (stage: HTMLElement) => {
  const width = stage.offsetWidth;
  const height = stage.offsetHeight;
  if (width <= 0 || height <= 0) throw new Error('统计内容尚未完成布局');
  const ratio = Math.min(
    EXPORT_MAX_RATIO,
    Math.max(1, EXPORT_TARGET_HEIGHT / height),
    EXPORT_MAX_SIDE / Math.max(width, height),
    Math.sqrt(EXPORT_MAX_PIXELS / (width * height)),
  );
  const pixelWidth = Math.max(1, Math.min(EXPORT_MAX_SIDE, Math.round(width * ratio)));
  const pixelHeight = Math.max(
    1,
    Math.min(
      EXPORT_MAX_SIDE,
      Math.round(height * ratio),
      Math.floor(EXPORT_MAX_PIXELS / pixelWidth),
    ),
  );
  const clone = stage.cloneNode(true) as HTMLElement;
  const sources = [stage, ...Array.from(stage.querySelectorAll<HTMLElement | SVGElement>('*'))];
  const targets = [clone, ...Array.from(clone.querySelectorAll<HTMLElement | SVGElement>('*'))];
  const resources = new Map<string, string>();
  const imageSources = new Map<string, HTMLImageElement>();
  const cssUrls = /url\(\s*(['"]?)(.*?)\1\s*\)/g;

  sources.forEach((source, index) => {
    const target = targets[index]!;
    const computed = getComputedStyle(source);
    // 仅复制白名单内的已解析计算值，主题变量因此不会以 var() 形式残留。
    for (const property of SHARE_STYLE_PROPERTIES) {
      const value = computed.getPropertyValue(property);
      if (value) target.style.setProperty(property, value);
    }
    target.style.animation = 'none';
    target.style.transition = 'none';
    for (const match of target.style.cssText.matchAll(cssUrls)) {
      const url = match[2];
      if (url && !url.startsWith('#') && !url.startsWith('data:') && isAllowedShareResourceUrl(url))
        resources.set(url, '');
    }
    if (source instanceof HTMLImageElement && target instanceof HTMLImageElement) {
      const url = source.currentSrc || source.src;
      target.removeAttribute('srcset');
      target.removeAttribute('sizes');
      target.removeAttribute('loading');
      if (url && isAllowedShareResourceUrl(url)) {
        target.src = url;
        if (!url.startsWith('data:')) {
          resources.set(url, '');
          imageSources.set(url, source);
        }
      } else if (url) {
        // 非白名单协议不发起请求，用透明占位保持原有占位层可见。
        target.src = TRANSPARENT_IMAGE_DATA_URL;
      }
    }
  });

  const urls = [...resources.keys()];
  let next = 0;
  // 并发最多三路，仅在本次导出内去重，避免长期缓存占用内存。
  await Promise.all(
    Array.from({ length: Math.min(3, urls.length) }, async () => {
      while (next < urls.length) {
        const url = urls[next++]!;
        const source = imageSources.get(url);
        const loaded = source ? readLoadedImage(source) : '';
        if (loaded) {
          resources.set(url, loaded);
          continue;
        }
        resources.set(url, await blobToDataUrl(await fetchShareResource(url)));
      }
    }),
  );

  for (const target of targets) {
    target.style.cssText = target.style.cssText.replace(cssUrls, (match, _quote, url: string) => {
      const dataUrl = resources.get(url);
      if (dataUrl) return `url("${dataUrl}")`;
      if (url.startsWith('#') || url.startsWith('data:') || isAllowedShareResourceUrl(url))
        return match;
      return `url("${TRANSPARENT_IMAGE_DATA_URL}")`;
    });
    if (target instanceof HTMLImageElement) {
      const inlined = resources.get(target.src);
      if (inlined) {
        target.src = inlined;
        // 等待超时后资源请求仍可能成功，不能把加载中的透明态固化进最终图片。
        target.style.opacity = '1';
        target
          .closest('.cover-container')
          ?.querySelectorAll<HTMLElement>(':scope > div')
          .forEach((placeholder) => {
            placeholder.style.display = 'none';
          });
      }
    }
  }
  // 逻辑方向的定位属性会覆盖 left/top；清除离屏坐标，避免自包含 SVG 仍把内容移到画布外。
  clone.style.removeProperty('inset-block');
  clone.style.removeProperty('inset-inline');
  Object.assign(clone.style, {
    position: 'relative',
    right: 'auto',
    bottom: 'auto',
    left: '0',
    top: '0',
    margin: '0',
    transform: 'none',
    visibility: 'visible',
    width: `${width}px`,
    height: `${height}px`,
  });
  const xml = new XMLSerializer().serializeToString(clone);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${pixelWidth}" height="${pixelHeight}" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none"><foreignObject width="${width}" height="${height}">${xml}</foreignObject></svg>`;
  // 使用自包含数据 URL，避免含 foreignObject 的 Blob URL 在 Chromium 中污染画布。
  const image = await loadImage(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
  const canvas = document.createElement('canvas');
  canvas.width = pixelWidth;
  canvas.height = pixelHeight;
  try {
    const context = canvas.getContext('2d');
    if (!context) throw new Error('当前环境不支持图片栅格化');
    context.drawImage(image, 0, 0, pixelWidth, pixelHeight);
    return { dataUrl: canvas.toDataURL('image/png'), width: pixelWidth, height: pixelHeight };
  } finally {
    canvas.width = canvas.height = 0;
  }
};
