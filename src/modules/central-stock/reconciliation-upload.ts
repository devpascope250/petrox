import type { FastifyRequest } from "fastify";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { storeUpload } from "../../utils/upload-store.js";

export async function parseReconciliationMultipart(request: FastifyRequest) {
  const fields: Record<string, unknown> = {};
  const uploadDirectory = path.join(process.cwd(), "uploads");
  await mkdir(uploadDirectory, { recursive: true });

  for await (const part of request.parts()) {
    if (part.type === "field") {
      if (part.fieldname !== "supportingDocUrl") fields[part.fieldname] = part.value;
      continue;
    }

    if (part.fieldname !== "supportingDoc" && part.fieldname !== "supportingDocUrl") {
      part.file.resume();
      continue;
    }

    const originalName = path.basename(part.filename);
    const extension = path.extname(originalName);
    const baseName = path.basename(originalName, extension);
    const filename = `${baseName}-${Date.now()}-${randomUUID()}${extension}`;
    fields.supportingDocUrl = await storeUpload(part.file, filename, path.join(uploadDirectory, filename), `/uploads/${filename}`);
  }

  return fields;
}
