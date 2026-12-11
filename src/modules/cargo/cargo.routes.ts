import type { FastifyPluginAsync } from "fastify";
import { created, success } from "../../shared/http/index.js";
import {
  cargoReceivedDatePamasSchema,
  cargoStatusPamasSchema,
  recordIdParamsSchema,
  idParamsSchema,
  parseInput,
} from "../../shared/validation/index.js";
import { CargoService } from "./cargo.service.js";
import { CargoRepository } from "./cargo.repository.js";
import {
  cargoListQuerySchema, changeCargoDepotSchema, createCargoSchema, fileSchema, returnCargoSchema,
} from "./cargo.schema.js";
import { readCargoUpload } from "./cargo-upload.js";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { storeUpload } from "../../utils/upload-store.js";

const routes: FastifyPluginAsync = async (app) => {
  const service = new CargoService(new CargoRepository(app.prisma), app.config);
  app.get(
    "/",
    {
      preHandler: [
        app.authenticate,
        app.authorize("cargo.read", "cargo.manage"),
      ],
    },
    async (request) =>
      success(await service.list(parseInput(cargoListQuerySchema, request.query))),
  );
  app.get(
    "/:id",
    {
      preHandler: [
        app.authenticate,
        app.authorize("cargo.read", "cargo.manage"),
      ],
    },
    async (request) =>
      success(
        await service.find(parseInput(recordIdParamsSchema, request.params).id),
      ),
  );

  app.post(
    "/",
    {
      preHandler: [
        app.authenticate,
        app.authorize("cargo.create", "cargo.manage"),
      ],
    },
    async (request, reply) => {
      /*
       * Two documents, kept apart by the field they arrive under: the bill of
       * lading and the like belong to the shipment, the supplier's proforma to
       * the PFI raised with it. They used to share one slot, so whichever file
       * arrived last became the cargo's and the PFI got none.
       */
      const { fields, files } = await readCargoUpload(request, {
        supportingDocUrl: ["supportingDocUrl", "supportingDoc", "supportingDocument"],
        pfiSupportingDocUrl: ["pfiSupportingDocUrl", "pfiSupportingDoc", "pfiDocument"],
      });

      const input = parseInput(createCargoSchema, fields);
      if (files.supportingDocUrl) input.supportingDocUrl = files.supportingDocUrl;
      // Only of any use when a PFI came with the shipment.
      if (input.pfi && files.pfiSupportingDocUrl) {
        input.pfi.supportingDocUrl = files.pfiSupportingDocUrl;
      }

      const cargo = await service.create(input);

      return created(reply, cargo);
    },
  );
  app.put(
    "/:id",
    {
      preHandler: [
        app.authenticate,
        app.authorize("cargo.edit", "cargo.manage"),
      ],
    },
    async (request, reply) => {
      const fields: Record<string, unknown> = {};

      let uploadedFile:
        | {
            originalName: string;
            filename: string;
            mimetype: string;
            path: string;
            url: string;
          }
        | undefined;

      const uploadDir = path.join(process.cwd(), "uploads");

      await mkdir(uploadDir, { recursive: true });

      for await (const part of request.parts()) {
        if (part.type === "field") {
          fields[part.fieldname] = part.value;
          continue;
        }

        if (part.type === "file") {
          const originalName = path.basename(part.filename);
          const extension = path.extname(originalName);
          const nameWithoutExtension = path.basename(originalName, extension);

          const timestamp = new Date()
            .toISOString()
            .replace(/[-:TZ.]/g, "")
            .slice(0, 17);

          const filename = `${nameWithoutExtension}-${timestamp}${extension}`;

          const filepath = path.join(uploadDir, filename);

          const storedUrl = await storeUpload(part.file, filename, filepath, `/uploads/${filename}`);

          uploadedFile = {
            url: storedUrl,
            originalName: part.filename,
            filename,
            mimetype: part.mimetype,
            path: filepath,
          };
        }
      }

      const input = parseInput(createCargoSchema, fields);

      if (uploadedFile) {
        input.supportingDocUrl = uploadedFile.url;
      }

      const cargo = await service.update(
        parseInput(recordIdParamsSchema, request.params).id,
        input,
      );

      return created(reply, cargo);
    },
  );

  /**
   * Moves an **approved** shipment to another depot, taking its batches with
   * it. JSON: `{ "deportId": "…" }`.
   *
   * Its own route rather than part of `PUT /:id`, which is closed once a
   * shipment is approved: the figures are settled by then, but a depot can
   * simply have been keyed in wrong and still needs correcting. Gated on
   * `cargo.edit`, the same permission the edit it stands in for needed.
   */
  app.patch(
    "/:id/depot",
    { preHandler: [app.authenticate, app.authorize("cargo.edit", "cargo.manage")] },
    async (request) =>
      success(await service.changeDepot(
        parseInput(recordIdParamsSchema, request.params).id,
        parseInput(changeCargoDepotSchema, request.body).deportId,
      )),
  );

  /**
   * How far this shipment's litres have travelled, and whether it can still go
   * back to the supplier. The same calculation the return applies, so what is
   * shown and what is allowed cannot disagree.
   */
  app.get(
    "/:id/movement",
    { preHandler: [app.authenticate, app.authorize("cargo.read", "cargo.manage")] },
    async (request) =>
      success(await service.movement(parseInput(recordIdParamsSchema, request.params).id)),
  );

  /**
   * Sends an approved shipment back to the supplier, with or without a
   * replacement to come. Nothing is rewritten: the cargo keeps its figures and
   * a `CargoReturn` records what went back, why, and what is owed for it.
   *
   * JSON, or multipart when a document comes with it — the credit note or the
   * correspondence agreeing the return.
   */
  app.post(
    "/:id/return",
    { preHandler: [app.authenticate, app.authorize("cargo.edit", "cargo.manage")] },
    async (request, reply) => {
      let body: unknown = request.body;
      if (request.isMultipart()) {
        const { fields, files } = await readCargoUpload(request, {
          supportingDocUrl: ["supportingDocUrl", "supportingDoc", "supportingDocument", "document"],
        });
        body = { ...fields, ...(files.supportingDocUrl ? { supportingDocUrl: files.supportingDocUrl } : {}) };
      }
      return created(reply, await service.returnCargo(
        parseInput(recordIdParamsSchema, request.params).id,
        parseInput(returnCargoSchema, body),
        request.contextUser!.userId,
      ));
    },
  );

  /**
   * The shipment raised in place of one that went back. A cargo in its own
   * right — `pending` until it arrives and is approved — linked to the return
   * so either record shows the other.
   */
  app.post(
    "/:id/replacement",
    { preHandler: [app.authenticate, app.authorize("cargo.create", "cargo.manage")] },
    async (request, reply) => {
      const { fields, files } = request.isMultipart()
        ? await readCargoUpload(request, {
            supportingDocUrl: ["supportingDocUrl", "supportingDoc", "supportingDocument"],
            pfiSupportingDocUrl: ["pfiSupportingDocUrl", "pfiSupportingDoc", "pfiDocument"],
          })
        : { fields: request.body, files: {} as Record<string, string | undefined> };

      const input = parseInput(createCargoSchema, fields);
      if (files.supportingDocUrl) input.supportingDocUrl = files.supportingDocUrl;
      if (input.pfi && files.pfiSupportingDocUrl) input.pfi.supportingDocUrl = files.pfiSupportingDocUrl;

      return created(reply, await service.createReplacement(
        parseInput(recordIdParamsSchema, request.params).id,
        input,
      ));
    },
  );

  app.put(
    "/status/:id/:status/:date",
    {
      preHandler: [
        app.authenticate,
        app.authorize("cargo.edit", "cargo.manage"),
      ],
    },
    async (request, reply) =>
      created(
        reply,
        await service.updateStatus(
          parseInput(recordIdParamsSchema, request.params).id,
          parseInput(cargoStatusPamasSchema, request.params).status,
          parseInput(cargoReceivedDatePamasSchema, request.params).date
        ),
      ),
  );
};

export default routes;
