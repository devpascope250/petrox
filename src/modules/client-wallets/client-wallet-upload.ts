import type { FastifyRequest } from "fastify";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { storeUpload } from "../../utils/upload-store.js";

export async function parseWalletMovementMultipart(request: FastifyRequest) {
  const fields: Record<string, unknown> = {};
  let uploadedDocUrl: string | undefined;
  const uploadDirectory = path.join(process.cwd(), "uploads");
  await mkdir(uploadDirectory, { recursive: true });

  for await (const part of request.parts()) {
    if (part.type === "field") {
      fields[part.fieldname] = part.value;
      continue;
    }

    if (!["supportingDocUrl", "supportingDoc", "supportingDocument", "slip"].includes(part.fieldname)) {
      part.file.resume();
      continue;
    }

    const originalName = path.basename(part.filename);
    const extension = path.extname(originalName);
    const baseName = path.basename(originalName, extension) || "supporting-document";
    const filename = `${baseName}-${Date.now()}-${randomUUID()}${extension}`;
    uploadedDocUrl = await storeUpload(part.file, filename, path.join(uploadDirectory, filename), `/uploads/${filename}`);
  }

  return uploadedDocUrl ? { ...fields, supportingDocUrl: uploadedDocUrl } : fields;
}
