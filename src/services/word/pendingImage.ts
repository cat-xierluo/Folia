import { markdownBlobImageReferences } from '../markdownImagePathNormalizer';
import type { ImageAsset, ImageAssetStore } from '../imageAssetService';

export type WordPendingImages = ReadonlyMap<string, Pick<ImageAsset, 'bytes' | 'mime'>>;
export type PendingWordImageProblem = 'missing' | 'unsupported' | 'tooLarge' | 'invalid' | 'unsupportedPlacement';
export class PendingWordImageError extends Error {
  readonly problem: PendingWordImageProblem;
  readonly lines: number[];
  constructor(problem: PendingWordImageProblem, lines: number[] = []) {
    super(problem);
    this.problem = problem;
    this.lines = lines;
  }
}

export function pendingWordImageMessageKey(problem: PendingWordImageProblem) {
  const keys = {
    missing: 'wordPendingImageMissing', unsupported: 'wordPendingImageUnsupported',
    tooLarge: 'wordPendingImageTooLarge', invalid: 'wordPendingImageInvalid',
    unsupportedPlacement: 'wordPendingImagePlacement',
  } as const;
  return keys[problem];
}

// 与原生 `MAX_MANAGED_ASSET_BYTES` / `MAX_MEDIA_BYTES` 的 20 MiB 单图上限一致。
const MAX_WORD_MEMORY_IMAGE_BYTES = 20 * 1024 * 1024;

/** 导出开始时只记录该正文引用的内存资源；不持久化、不读取其他文档或磁盘。 */
export function captureWordPendingImages(store: ImageAssetStore, content: string): WordPendingImages {
  const images = new Map<string, Pick<ImageAsset, 'bytes' | 'mime'>>();
  const references = markdownBlobImageReferences(content);
  for (const asset of store.list()) {
    if (references.has(asset.objectUrl)) {
      // Store 不会修改已注册图片的原始字节；仅保留本次调用的资源引用，避免复制大图。
      images.set(asset.objectUrl, { bytes: asset.bytes, mime: asset.mime });
    }
  }
  return images;
}

export function getWordPendingImage(url: string, images?: WordPendingImages): {
  bytes: Uint8Array; type: 'jpg' | 'png' | 'gif' | 'bmp';
} {
  const image = images?.get(url);
  if (!image) throw new PendingWordImageError('missing');
  if (!image.bytes.byteLength) throw new PendingWordImageError('invalid');
  if (image.bytes.byteLength > MAX_WORD_MEMORY_IMAGE_BYTES) throw new PendingWordImageError('tooLarge');
  // DOCX ImageRun 仅支持现有的这几种位图，不把其他格式静默标成 PNG。
  switch (image.mime.toLowerCase()) {
    case 'image/jpeg': case 'image/jpg': return { bytes: image.bytes, type: 'jpg' };
    case 'image/png': return { bytes: image.bytes, type: 'png' };
    case 'image/gif': return { bytes: image.bytes, type: 'gif' };
    case 'image/bmp': case 'image/x-ms-bmp': return { bytes: image.bytes, type: 'bmp' };
    default: throw new PendingWordImageError('unsupported');
  }
}
