import type { FastifyPluginAsync } from "fastify";
import { created, success } from "../../shared/http/index.js";
import {
  cargoReceivedDatePamasSchema,
  cargoStatusPamasSchema,
  cuidParamsSchema,
  id2ParamsSchema,
  idParamsSchema,
  parseInput,
  t1ExtraStatusPamasSchema,
} from "../../shared/validation/index.js";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { CentralStockService } from "./central-stock.service.js";
import { CentralStockRepository } from "./central-stock.repository.js";
import { StockClearanceRepository } from "../stock clearance/clearance.repository.js";
import { StockClearanceService } from "../stock clearance/clearance.service.js";
import { createStockClearanceSchema } from "../stock clearance/clearance.schema.js";
import { parseClearanceMultipart } from "../stock clearance/clearance-upload.js";
import { parseReconciliationMultipart } from "./reconciliation-upload.js";
import {
  centralStockReportQuerySchema,
  createCentralStockSchema,
  stockReconciliationsBodySchema,
  stockTransactionSchema,
} from "./central-stock.schema.js";
import { storeUpload } from "../../utils/upload-store.js";
const routes: FastifyPluginAsync = async (app) => {
  const service = new CentralStockService(new CentralStockRepository(app.prisma), app.config);
  // The client raises a clearance here rather than on `/stock-clearances`, so
  // this is the path that has to email the authorizers too: hence the db.
  const clearanceService = new StockClearanceService(
    new StockClearanceRepository(app.prisma), app.config, app.prisma);
  app.get(
    "/",
    {
      preHandler: [
        app.authenticate,
        app.authorize("central.stock.read", "central.stock.manage"),
      ],
    },
    async (request) => success(await service.list(parseInput(centralStockReportQuerySchema, request.query))),
  );

  app.post(
    "/",
    {
      preHandler: [
        app.authenticate,
        app.authorize("central.stock.create", "central.stock.manage"),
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

      const input = parseInput(createCentralStockSchema, {...fields, createdBy: request.contextUser?.userId});
      if (uploadedFile) {
        input.supportingDocUrl = uploadedFile.url;
      }

      const cargo = await service.create(input);
      return created(reply, cargo);
    },
  );

  app.put(
    "/transaction",
    {
      preHandler: [
        app.authenticate,
        app.authorize("central.stock.edit", "central.stock.manage"),
      ],
    },
    async (request, reply) =>
      created(
        reply,
        await service.recordStatus(parseInput(stockTransactionSchema, request.body),request.contextUser?.userId ?? ""
        ),
      ),
  );

  app.post(
    "/clearance",
    {
      preHandler: [
        app.authenticate,
        app.authorize("central.stock.edit", "central.stock.manage"),
      ],
    },
    async (request, reply) => {
      const fields = await parseClearanceMultipart(request);
      return created(reply, await clearanceService.create(
        parseInput(createStockClearanceSchema, {
          ...fields,
          clearedBy: request.contextUser?.userId,
        }),
      ));
    },
  );

    app.post(
    "/reconciliation",
    {
      preHandler: [
        app.authenticate,
        app.authorize("central.stock.edit", "central.stock.manage"),
      ],
    },
    async (request, reply) => {
      const fields = request.isMultipart()
        ? await parseReconciliationMultipart(request)
        : (request.body as Record<string, unknown>);
      return created(
        reply,
        await service.createReconsiliation(parseInput(stockReconciliationsBodySchema, {
          ...fields,
          createdBy: request.contextUser?.userId,
        })),
      );
    },
  );
};

export default routes;
