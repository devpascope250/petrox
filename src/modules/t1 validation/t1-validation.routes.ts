import { tripFilterOptions } from "../nominations/trip-filters.js";
import { BusinessError } from "../../utils/errors.js";
import type { FastifyPluginAsync } from "fastify";
import { created, success } from "../../shared/http/index.js";
import {
  cargoReceivedDatePamasSchema,
  cargoStatusPamasSchema,
  cuidParamsSchema,
  pagedDatesQuerySchema,
  id2ParamsSchema,
  idParamsSchema,
  parseInput,
  t1ExtraStatusPamasSchema,
} from "../../shared/validation/index.js";
import { T1RaiseService, T1ValidationSrvice } from "./t1-validation.service.js";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { T1RaiseRepository, T1ValidationRepository } from "./t1-validation.repository.js";
import {
  createT1ValidationsSchema, t1ListQuerySchema,
  t1RaiseOrdersQuerySchema, t1RaiseTripsQuerySchema, t1RaiseVehiclesQuerySchema,
} from "./t1-validation.schema.js";
import { storeUpload } from "../../utils/upload-store.js";

const routes: FastifyPluginAsync = async (app) => {
  const service = new T1ValidationSrvice(new T1ValidationRepository(app.prisma), app.config);
  const raise = new T1RaiseService(new T1RaiseRepository(app.prisma));

  /*
   * Finding the trip a customs document belongs to: order → truck → trip.
   *
   * Registered before `/:id`, or Fastify would read "raise" as an id. Gated on
   * the T1 **create** permission as well as read: these exist to raise one, and
   * somebody who may raise a T1 must be able to find its trip even where the
   * nominations list is not theirs to see.
   */
  const canFind = {
    preHandler: [
      app.authenticate,
      app.authorize("t1.validation.create", "t1.validation.read", "t1.validation.manage"),
    ],
  };
  app.get("/raise/orders", canFind, async (request) =>
    success(await raise.orders(parseInput(t1RaiseOrdersQuerySchema, request.query))));
  app.get("/raise/vehicles", canFind, async (request) =>
    success(await raise.vehicles(parseInput(t1RaiseVehiclesQuerySchema, request.query))));
  app.get("/raise/trips", canFind, async (request) =>
    success(await raise.trips(parseInput(t1RaiseTripsQuerySchema, request.query))));
  app.get(
    "/",
    {
      preHandler: [
        app.authenticate,
        app.authorize("t1.validation.read", "t1.validation.manage"),
      ],
    },
    async (request) => success(await service.list(parseInput(t1ListQuerySchema, request.query))),
  );
  // The filter choices: the trips' own, plus customs offices and exporting countries in use.
  app.get(
    "/filters",
    { preHandler: [app.authenticate, app.authorize("t1.validation.read", "t1.validation.manage")] },
    async () => {
      const [trip, offices, countries] = await Promise.all([
        tripFilterOptions(app.prisma),
        app.prisma.extraT1Validation.findMany({ distinct: ["customOffice"], select: { customOffice: true }, orderBy: { customOffice: "asc" } }),
        app.prisma.t1Validation.findMany({ distinct: ["exportingCountry"], select: { exportingCountry: true }, orderBy: { exportingCountry: "asc" } }),
      ]);
      return success({
        ...trip,
        customOffices: offices.map((o: { customOffice: string }) => o.customOffice).filter(Boolean),
        exportingCountries: countries.map((c: { exportingCountry: string }) => c.exportingCountry).filter(Boolean),
      });
    },
  );

    app.get(
    "/confirmed/validations",
    {
      preHandler: [
        app.authenticate,
        app.authorize("t1.validation.read", "t1.validation.manage"),
      ],
    },
    async () => success(await service.listByCompleted()),
  );
  app.get(
    "/:id",
    {
      preHandler: [
        app.authenticate,
        app.authorize("t1.validation.read", "t1.validation.manage"),
      ],
    },
    async (request) =>
      success(
        await service.find(parseInput(idParamsSchema, request.params).id),
      ),
  );

  app.post(
    "/",
    {
      preHandler: [
        app.authenticate,
        app.authorize("t1.validation.create", "t1.validation.manage"),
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

      const input = parseInput(createT1ValidationsSchema, {...fields, createdBy: request?.contextUser?.userId });

      // A new T1 needs both (user, 2026-12-23); rows already on record and edits are not held to it.
      if (!input.sdReference) {
        throw new BusinessError("T1_SD_REFERENCE_REQUIRED", "Type the declaration reference this T1 was cleared under");
      }
      if (!uploadedFile) {
        throw new BusinessError("T1_DOCUMENT_REQUIRED", "Attach the supporting document (the T1)");
      }
      input.supportingDocUrl = uploadedFile.url;

      const cargo = await service.create(input);

      return created(reply, cargo);
    },
  );
  app.put(
    "/:id/:id2",
    {
      preHandler: [
        app.authenticate,
        app.authorize("t1.validation.edit", "t1.validation.manage"),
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

      const input = parseInput(createT1ValidationsSchema, fields);

      if (uploadedFile) {
        input.supportingDocUrl = uploadedFile.url;
      }

      const cargo = await service.update(
        parseInput(idParamsSchema, request.params).id, parseInput(id2ParamsSchema, request.params).id2,
        input,
      );

      return created(reply, cargo);
    },
  );

  app.put(
    "/status/:id/:status",
    {
      preHandler: [
        app.authenticate,
        app.authorize("t1.validation.edit", "t1.validation.manage"),
      ],
    },
    async (request, reply) =>
      created(
        reply,
        await service.updateStatus(
          parseInput(idParamsSchema, request.params).id,
          parseInput(t1ExtraStatusPamasSchema, request.params).status,
        ),
      ),
  );
};

export default routes;
