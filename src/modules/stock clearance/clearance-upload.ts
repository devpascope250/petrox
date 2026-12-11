import type { FastifyRequest } from "fastify";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { storeUpload } from "../../utils/upload-store.js";

export async function parseClearanceMultipart(request: FastifyRequest) {
  const fields: Record<string, unknown> = {};
  const uploadDir = path.join(process.cwd(), "uploads");
  await mkdir(uploadDir, { recursive: true });

  for await (const part of request.parts()) {
    if (part.type === "field") {
      fields[part.fieldname] = part.value;
      continue;
    }

    const documentField = part.fieldname === "supportingDoc" || part.fieldname === "supportingDocUrl"
      ? "supportingDocUrl"
      : part.fieldname === "dmsDoc" || part.fieldname === "dmsDocUrl"
        ? "dmsDocUrl"
        : part.fieldname === "assessmentDoc" || part.fieldname === "assessmentDocUrl"
          ? "assessmentDocUrl"
          : part.fieldname === "paymentDoc" || part.fieldname === "paymentDocUrl"
            ? "paymentDocUrl"
            : null;
    if (!documentField) {
      part.file.resume();
      continue;
    }

    const originalName = path.basename(part.filename);
    const extension = path.extname(originalName);
    const nameWithoutExtension = path.basename(originalName, extension);
    const filename = `${nameWithoutExtension}-${Date.now()}-${randomUUID()}${extension}`;
    fields[documentField] = await storeUpload(part.file, filename, path.join(uploadDir, filename), `/uploads/${filename}`);
  }

  return fields;
}
