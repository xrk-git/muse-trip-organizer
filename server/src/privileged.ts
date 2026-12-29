// Privileged host functions for Trip Organizer.
//
// The only host capability the artifact needs beyond the fixed ctx API is
// image transcoding: ctx.inference.complete accepts JPEG/PNG vision inputs
// only, and raw phone uploads defeat it — iPhone screenshots arrive as
// full-resolution PNGs (commonly 1320×2868, several MB), HEIC originals keep
// a format the vision endpoint rejects, and the client-supplied mime label
// can disagree with the actual bytes. normalizeInferenceImage is the single
// gate every inference-bound image passes through: it strips a data-URL
// prefix, validates the base64, sniffs the REAL format from the file header
// (never trusting the label), decodes with Bun.Image, resizes to a bounded
// edge and re-encodes as a bounded JPEG. Every failure returns a specific,
// locatable reason instead of a bare "inference failed".
import { definePrivilegedContracts, definePrivilegedHandlers, z } from "@hatch/space-sdk";

// This module is bundled on its own and runs apart from the actions, so it
// does not share i18n.ts with them: the language comes with each request.
let lang: "en" | "zh" = "en";
const tr = (en: string, zh: string): string => (lang === "zh" ? zh : en);

export const privileged = definePrivilegedContracts({
  normalizeInferenceImage: {
    request: z.object({
      dataBase64: z.string(),
      mimeType: z.string().default("image/jpeg"),
      index: z.number().int().min(0).default(0),
      lang: z.enum(["en", "zh"]).default("en"),
    }),
    response: z.object({
      ok: z.boolean(),
      dataBase64: z.string(),
      width: z.number(),
      height: z.number(),
      bytes: z.number(),
      sourceFormat: z.string(),
      sourceBytes: z.number(),
      error: z.string(),
    }),
    timeoutMs: 60000,
  },
});

const MAX_EDGE = 1568;
const MAX_OUT_BYTES = 1_100_000;
const MAX_RAW_BYTES = 15_000_000;

function decodeBase64(data: string): Uint8Array {
  const bin = atob(data);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function encodeBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function sniffImageFormat(bytes: Uint8Array): string | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpeg";
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) return "png";
  if (
    bytes.length >= 12 &&
    String.fromCharCode(bytes[0] ?? 0, bytes[1] ?? 0, bytes[2] ?? 0, bytes[3] ?? 0) === "RIFF" &&
    String.fromCharCode(bytes[8] ?? 0, bytes[9] ?? 0, bytes[10] ?? 0, bytes[11] ?? 0) === "WEBP"
  ) return "webp";
  if (bytes.length >= 6 && String.fromCharCode(...bytes.subarray(0, 6)).startsWith("GIF8")) return "gif";
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return "bmp";
  if (
    bytes.length >= 4 &&
    ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) ||
      (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a))
  ) return "tiff";
  if (bytes.length >= 12 && String.fromCharCode(...bytes.subarray(4, 8)) === "ftyp") {
    const brand = String.fromCharCode(...bytes.subarray(8, 12)).toLowerCase();
    if (["heic", "heix", "hevc", "hevx", "mif1", "msf1", "heim", "heis"].includes(brand)) return "heic";
    if (["avif", "avis", "mif2"].includes(brand)) return "avif";
  }
  return null;
}

function errorDetail(e: unknown): string {
  if (e instanceof Error) {
    const code = (e as Error & { code?: unknown }).code;
    return typeof code === "string" && code ? tr(`${code}: ${e.message}`, `${code}：${e.message}`) : e.message;
  }
  return String(e);
}

type NormalizeResult = {
  ok: boolean;
  dataBase64: string;
  width: number;
  height: number;
  bytes: number;
  sourceFormat: string;
  sourceBytes: number;
  error: string;
};

function failure(error: string, sourceBytes = 0, sourceFormat = ""): NormalizeResult {
  return { ok: false, dataBase64: "", width: 0, height: 0, bytes: 0, sourceFormat, sourceBytes, error };
}

async function normalizeImage(args: { dataBase64: string; mimeType: string; index: number }): Promise<NormalizeResult> {
  const label = tr(`Image ${args.index + 1}`, `第 ${args.index + 1} 张图片`);
  let raw = typeof args.dataBase64 === "string" ? args.dataBase64.trim() : "";
  if (raw.startsWith("data:")) {
    const comma = raw.indexOf(",");
    const header = comma >= 0 ? raw.slice(0, comma) : "";
    if (comma < 0 || !/^data:image\/[a-z0-9.+-]+;base64$/i.test(header)) {
      return failure(tr(`${label}: the data URL is malformed (${header.slice(0, 60) || "no prefix"}). Please upload the original image again.`, `${label}的 data URL 格式不正确（${header.slice(0, 60) || "无前缀信息"}），请重新上传原图。`));
    }
    raw = raw.slice(comma + 1);
  }
  raw = raw.replace(/\s+/g, "");
  if (!raw) return failure(tr(`${label} is empty. Please upload it again.`, `${label}内容为空，请重新上传。`));
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw) || raw.length % 4 === 1) {
    return failure(tr(`${label}: the base64 data is incomplete or damaged. Please upload the original image again.`, `${label}的 base64 编码不完整或已损坏，请重新上传原图。`));
  }
  const padding = raw.endsWith("==") ? 2 : raw.endsWith("=") ? 1 : 0;
  const approxBytes = Math.floor((raw.length * 3) / 4) - padding;
  if (approxBytes > MAX_RAW_BYTES) {
    return failure(
      tr(`${label} is too large (about ${(approxBytes / 1_000_000).toFixed(1)} MB, the limit is ${MAX_RAW_BYTES / 1_000_000} MB). Please compress it or use a screenshot.`, `${label}过大（约 ${(approxBytes / 1_000_000).toFixed(1)} MB，上限 ${MAX_RAW_BYTES / 1_000_000} MB），请压缩或截图后重试。`),
      approxBytes,
    );
  }
  let bytes: Uint8Array;
  try {
    bytes = decodeBase64(raw);
  } catch {
    return failure(tr(`${label}: the base64 data cannot be decoded. Please upload the original image again.`, `${label}的 base64 无法解码，请重新上传原图。`));
  }
  if (bytes.length < 16) return failure(tr(`${label} is too small (${bytes.length} bytes) to be a complete image. Please upload it again.`, `${label}文件过小（${bytes.length} 字节），不像一张完整的图片，请重新上传。`), bytes.length);
  const sniffed = sniffImageFormat(bytes);
  let meta: Bun.Image.Metadata;
  try {
    meta = await new Bun.Image(bytes, { maxPixels: 60_000_000 }).metadata();
  } catch (e) {
    return failure(
      tr(`${label} cannot be decoded: labelled ${args.mimeType || "unknown"}, detected as ${sniffed ?? "an unknown format"}, decoding failed (${errorDetail(e)}). Please try a JPG / PNG screenshot instead.`, `${label}无法解码：标注类型为 ${args.mimeType || "未知"}，文件头识别为 ${sniffed ?? "未知格式"}，解码失败（${errorDetail(e)}）。请更换为 JPG / PNG 截图后重试。`),
      bytes.length,
      sniffed ?? "",
    );
  }
  const sourceFormat = meta.format;
  const attempts: Array<{ edge: number; quality: number }> = [
    { edge: MAX_EDGE, quality: 86 },
    { edge: 1280, quality: 76 },
    { edge: 1024, quality: 70 },
  ];
  let lastError: unknown = null;
  for (const [attemptIdx, attempt] of attempts.entries()) {
    const scale = Math.min(1, attempt.edge / Math.max(meta.width, meta.height));
    const width = Math.max(1, Math.round(meta.width * scale));
    const height = Math.max(1, Math.round(meta.height * scale));
    try {
      const out = await new Bun.Image(bytes)
        .resize(width, height, { fit: "fill", withoutEnlargement: true })
        .jpeg({ quality: attempt.quality })
        .bytes();
      if (out.length > MAX_OUT_BYTES && attemptIdx < attempts.length - 1) continue;
      if (out.length < 3 || out[0] !== 0xff || out[1] !== 0xd8 || out[2] !== 0xff) {
        throw new Error(tr("The converted data is not a valid JPEG", "转码结果不是有效的 JPEG 数据"));
      }
      let outWidth = width;
      let outHeight = height;
      try {
        const m = await new Bun.Image(out).metadata();
        outWidth = m.width;
        outHeight = m.height;
      } catch {
        // Diagnostics fall back to the requested dimensions.
      }
      return {
        ok: true,
        dataBase64: encodeBase64(out),
        width: outWidth,
        height: outHeight,
        bytes: out.length,
        sourceFormat,
        sourceBytes: bytes.length,
        error: "",
      };
    } catch (e) {
      lastError = e;
    }
  }
  return failure(
    tr(`${label} could not be converted to JPEG: original format ${sourceFormat}, ${meta.width}×${meta.height}, ${(bytes.length / 1_000_000).toFixed(2)} MB (${errorDetail(lastError)}). Please try another image.`, `${label}转码为 JPEG 失败：原始格式 ${sourceFormat}、${meta.width}×${meta.height}、${(bytes.length / 1_000_000).toFixed(2)} MB（${errorDetail(lastError)}）。请更换图片后重试。`),
    bytes.length,
    sourceFormat,
  );
}

export const privilegedHandlers = definePrivilegedHandlers(privileged, {
  async normalizeInferenceImage(args) {
    lang = args.lang;
    try {
      return await normalizeImage(args);
    } catch (e) {
      return failure(tr(`The image could not be processed (${errorDetail(e)}). Please upload it again or try another one.`, `图片处理异常（${errorDetail(e)}），请重新上传或更换图片后重试。`));
    }
  },
});
