import { createWriteStream } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { AppError } from "./errors.js";

/** What the picture store (upload.ikwim.com) takes; anything else stays here. */
const PICTURES = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);

/** Where uploads are kept on this server, served at `/uploads/`. */
export const uploadDirectory = () => path.join(process.cwd(), "uploads");

const store = () => {
  const url = process.env.IMAGE_UPLOAD_URL?.trim().replace(/\/+$/, "");
  return url ? { url, key: process.env.IMAGE_UPLOAD_KEY?.trim() || null } : null;
};

/** Whether a file of this name goes to the picture store rather than ./uploads. */
export const goesToPictureStore = (filename: string) => Boolean(store()) && PICTURES.has(path.extname(filename).toLowerCase());

/**
 * Keeps one uploaded file and returns the address to record for it.
 *
 * A picture goes to the picture store (`IMAGE_UPLOAD_URL`, upload.ikwim.com)
 * and comes back as `<IMAGE_UPLOAD_URL>/images/<name>`. A document (PDF), or any
 * file when no store is set, is written to `localPath` and recorded as `localUrl`.
 * If the store cannot be reached the picture is kept here instead, so a sale at
 * the pump never fails for it (the log says so).
 */
export async function storeUpload(
  file: Readable & { truncated?: boolean },
  filename: string,
  localPath: string,
  localUrl: string,
): Promise<string> {
  const target = store();
  if (target && PICTURES.has(path.extname(filename).toLowerCase())) {
    const chunks: Buffer[] = [];
    for await (const chunk of file) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    if (file.truncated) throw new AppError(413, "FILE_TOO_LARGE", `${filename} is too large`);
    const body = Buffer.concat(chunks);
    try {
      return await sendToStore(target, body, filename);
    } catch (error) {
      // Refused as not a picture or too large: that is the sender's to fix.
      if (error instanceof AppError) throw error;
      console.warn(`[upload-store] ${filename} kept on this server: ${(error as Error).message}`);
      await mkdir(path.dirname(localPath), { recursive: true });
      await writeFile(localPath, body);
      return localUrl;
    }
  }
  await mkdir(path.dirname(localPath), { recursive: true });
  await pipeline(file, createWriteStream(localPath));
  return localUrl;
}

async function sendToStore(target: { url: string; key: string | null }, body: Buffer, filename: string): Promise<string> {
  const form = new FormData();
  form.append("image", new Blob([new Uint8Array(body)]), filename);
  // The store names it `<prefix>_<random>.<ext>`; the prefix says where it came from.
  form.append("prefix", "petrox");
  const response = await fetch(`${target.url}/upload`, {
    method: "POST",
    body: form,
    headers: target.key ? { "X-Upload-Key": target.key } : {},
    signal: AbortSignal.timeout(30_000),
  });
  const answer = (await response.json().catch(() => null)) as { ok?: boolean; name?: string; error?: string; message?: string } | null;
  if (!response.ok || !answer?.ok || !answer.name) {
    // A file the store refuses as not a picture is refused here too.
    if (response.status === 415 || response.status === 413) {
      throw new AppError(response.status, response.status === 413 ? "FILE_TOO_LARGE" : "UNSUPPORTED_FILE", answer?.message ?? "The picture was refused");
    }
    throw new Error(`picture store answered ${response.status} ${answer?.error ?? ""}`.trim());
  }
  return `${target.url}/images/${answer.name}`;
}
