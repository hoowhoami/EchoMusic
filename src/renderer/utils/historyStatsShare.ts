import axios from 'axios';

const EXPORT_TARGET_HEIGHT = 2048;
const EXPORT_MAX_RATIO = 3;
const EXPORT_MAX_SIDE = 8192;
const EXPORT_MAX_PIXELS = 16 * 1024 * 1024;
const RESOURCE_TIMEOUT = 6000;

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
    // 计算样式已解析主题变量，排除自定义变量以免重复序列化整套主题。
    for (const property of Array.from(computed)) {
      if (!property.startsWith('--'))
        target.style.setProperty(property, computed.getPropertyValue(property));
    }
    target.style.animation = 'none';
    target.style.transition = 'none';
    for (const match of target.style.cssText.matchAll(cssUrls)) {
      if (match[2] && !match[2].startsWith('#') && !match[2].startsWith('data:'))
        resources.set(match[2], '');
    }
    if (source instanceof HTMLImageElement && target instanceof HTMLImageElement) {
      const url = source.currentSrc || source.src;
      target.removeAttribute('srcset');
      target.removeAttribute('sizes');
      target.removeAttribute('loading');
      if (url) {
        target.src = url;
        if (!url.startsWith('data:')) {
          resources.set(url, '');
          imageSources.set(url, source);
        }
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
        const response = await axios.get<Blob>(url, {
          responseType: 'blob',
          timeout: RESOURCE_TIMEOUT,
          adapter: 'fetch',
          fetchOptions: { referrerPolicy: 'no-referrer' },
        });
        if (!response.data.size || !response.data.type.startsWith('image/')) {
          throw new Error('无法内联分享图片资源');
        }
        resources.set(url, await blobToDataUrl(response.data));
      }
    }),
  );

  for (const target of targets) {
    target.style.cssText = target.style.cssText.replace(cssUrls, (match, _quote, url: string) => {
      const dataUrl = resources.get(url);
      return dataUrl ? `url("${dataUrl}")` : match;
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
