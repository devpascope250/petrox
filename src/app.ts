import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import multipart from "@fastify/multipart";
import cookie from "@fastify/cookie";
import Fastify, { type FastifyServerOptions } from "fastify";
import fastifyStatic from "@fastify/static";
import path from "node:path";
import { serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";
import type { AppConfig } from "./config/env.js";
import authRoutes from "./modules/auth/auth.routes.js";
import moduleRoutes from "./modules/modules/modules.routes.js";
import roleRoutes from "./modules/roles/roles.routes.js";
import ItemsRoutes from "./modules/items/items.routes.js";
import ItemToleranceRateRoutes from "./modules/item-tolerance-rates/item-tolerance-rate.routes.js";
import userRoutes from "./modules/users/users.routes.js";
import SupplierRoutes from "./modules/supplier/supplier.routes.js";
import OrdersRoutes from "./modules/orders/orders.routes.js";
import DeportsRoutes from "./modules/deports/deport.routes.js";
import DepartmentRoutes from "./modules/company-structure/department.routes.js";
import OfficeRoutes from "./modules/company-structure/office.routes.js";
import RequisitionRoutes from "./modules/requisitions/requisition.routes.js";
import { lubBayRoutes } from "./modules/lubbay/lubbay.routes.js";
import { approvalLinkRoutes, moduleApproverRoutes } from "./modules/approvals/approvals.routes.js";
import { walletDepositRoutes } from "./modules/wallet-deposits/wallet-deposits.routes.js";
import { clientInvoiceRoutes } from "./modules/client-invoices/client-invoices.routes.js";
import { fleetOrderRoutes } from "./modules/fleet-orders/fleet-orders.routes.js";
import { expenseRoutes } from "./modules/expenses/expenses.routes.js";
import { stockAlertRoutes } from "./modules/stock-alerts/stock-alerts.js";
import { outOfSystemRoutes } from "./modules/out-of-system/out-of-system.routes.js";
import { cashReportRoutes } from "./modules/cash-reports/cash-reports.routes.js";
import { attendantLossRoutes } from "./modules/attendant-losses/attendant-losses.js";
import { cardApplicationRoutes } from "./modules/card-applications/card-applications.js";
import { noticeRoutes } from "./modules/notices/notices.routes.js";
import { tankDipRoutes } from "./modules/tank-dips/tank-dips.routes.js";
import { pumpTestRoutes } from "./modules/pump-tests/pump-tests.routes.js";
import { pssReportRoutes } from "./modules/pss-reports/pss-reports.routes.js";
import { b2bClientRoutes, b2bOrderRoutes, paymentModeRoutes, quotationRoutes } from "./modules/b2b/b2b.routes.js";
import TransporterRoutes from "./modules/transporters/transporter.routes.js";
import VehiclesRoutes from "./modules/vehicles/vehicles.routes.js";
import DriversRoutes from "./modules/drivers/driver.routes.js";
import StockRoutes from "./modules/stock/stock.routes.js";
import NominationsRoutes from "./modules/nominations/nominations.routes.js";
import CargoRoutes from "./modules/cargo/cargo.routes.js";
import CargoInvoiceRoutes from "./modules/cargo-invoices/cargo-invoice.routes.js";
import PfiRoutes from "./modules/pfi/pfi.routes.js";
import T1ValidationRoutes from "./modules/t1 validation/t1-validation.routes.js";
import CentralStockRoutes from "./modules/central-stock/central-stock.routes.js";
import CentralStockSalesRoutes from "./modules/central-stock/central-stock-sales.routes.js";
import { overlayRig } from "./shared/trips/rig-snapshot.js";
import StockClearanceRoutes from "./modules/stock clearance/clearance.routes.js";
import ClearanceAgentRoutes from "./modules/stock clearance/agents/agent.routes.js";
import ClearanceTaxRoutes from "./modules/stock clearance/taxes/tax.routes.js";
import ClearanceAuthorizerRoutes from "./modules/stock clearance/authorizers/clearance-authorizer.routes.js";
import PssRoutes from "./modules/sites/sites.routes.js";
import CuvesRoutes from "./modules/Cuve/cuve.routes.js";
import FuelSalesRoutes from "./modules/fuel-sales/fuel-sale.routes.js";
import ItemPricesRoutes from "./modules/item-prices/item-price.routes.js";
import ItemUnitsRoutes from "./modules/item-units/item-unit.routes.js";
import CardTypesRoutes from "./modules/card-types/card-type.routes.js";
import MobileRoutes from "./modules/mobile/auth/mobile.routes.js";
import MobileCardRoutes from "./modules/mobile/cards/cards.routes.js";
import MobileTransactionRoutes from "./modules/mobile/transactions/transactions.routes.js";
import MobileCouponSaleRoutes from "./modules/mobile/coupon-sales/coupon-sale.routes.js";
import PosTransactionRoutes from "./modules/pos-transactions/pos-transaction.routes.js";
import PumpIndexRoutes from "./modules/pump-indexes/pump-index.routes.js";
import MobilePumpIndexRoutes from "./modules/mobile/pump-indexes/mobile-pump-index.routes.js";
import DashboardRoutes from "./modules/dashboard/dashboard.routes.js";
import BackupRoutes from "./modules/backups/backup.routes.js";
import CompanySettingsRoutes from "./modules/company-settings/company-settings.routes.js";
import ClientCarsRoutes from "./modules/client-cars/client-car.routes.js";
import PumpRoutes from "./modules/pump/pump.routes.js";
import DisplayRoutes from "./modules/display/display.routes.js";
// TEMPORARY: the old-system item-mapping page; remove after the switch.
import LegacyItemsRoutes from "./modules/legacy-items/legacy-items.routes.js";
import NozzlesRoutes from "./modules/nozzle/nozzle.routes.js";
import ShiftsRoutes from "./modules/shifts/shift.routes.js";
import StockOutOrdersRoutes from "./modules/central stock Orders/order.routes.js";
import LocationRoutes from "./modules/locations/location.routes.js";
import FeeRoutes from "./modules/fees/fee.routes.js";
import ParkingRoutes from "./modules/parkings/parking.routes.js";
import VehicleLocationRoutes from "./modules/vehicle-locations/vehicle-location.routes.js";
import CompanyAccountRoutes from "./modules/company-accounts/company-account.routes.js";
import ClientWalletRoutes from "./modules/client-wallets/client-wallet.routes.js";
import CardsRoutes from "./modules/cards/cards.routes.js";
import ClientsRoutes from "./modules/clients/clients.routes.js";
import DiscountRoutes from "./modules/discounts/discount.routes.js";
import SubsidyRoutes from "./modules/subsidies/subsidy.routes.js";
import SubsidyVehiclesRoutes from "./modules/subsidies/subsidy-vehicles.routes.js";
import SubsidyTransactionsRoutes from "./modules/subsidies/subsidy-transactions.routes.js";
import CouponPlanRoutes from "./modules/coupon-plans/coupon-plan.routes.js";
import ClientCouponRoutes from "./modules/client-coupons/client-coupon.routes.js";
import CouponSaleRoutes from "./modules/coupon-sales/coupon-sale.routes.js";
import SupplyChainReport from "./modules/orders/orders.report.routes.js";
import OperationsReport from "./modules/orders/operations.report.routes.js";
import authPlugin from "./plugins/auth.js";
import jwtPlugin from "./plugins/jwt.js";
import prismaPlugin from "./plugins/prisma.js";
import { companyBrandFromDb, useCompanyBrand } from "./shared/emails/company-brand.js";
import { globalErrorHandler } from "./utils/error-handler.js";
import { success } from "./shared/http/index.js";

export async function buildApp(config: AppConfig, options: FastifyServerOptions = {}) {
  // Behind nginx every request comes from 127.0.0.1; trusting the local proxy's
  // X-Forwarded-For / -Proto gives the real client IP (rate limits) and scheme.
  const app = Fastify({bodyLimit: 10 * 1024 * 1024, trustProxy: "127.0.0.1,::1", logger: options.logger ?? { level: config.LOG_LEVEL, redact: ["req.headers.authorization", "req.headers.cookie", "body.password", "body.pin", "body.refreshToken", "body.token"] }, ...options });
  app.decorate("config", config);
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await app.register(helmet);
  await app.register(cors, {
    origin: config.CORS_ORIGIN.split(",").map((v) => v.trim()),
    credentials: true,
    // @fastify/cors defaults to GET,HEAD,POST, which blocks updates and deletes from the browser.
    methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
  });
  await app.register(rateLimit, { max: 100, timeWindow: "1 minute" });
  await app.register(prismaPlugin);
  // Every email shows the company's saved logo and details; this is where the
  // mail templates are given the profile to read them from.
  useCompanyBrand(companyBrandFromDb(app.prisma, config.STATIC_URL));
  await app.register(cookie);
  await app.register(jwtPlugin);
  await app.register(authPlugin);
  await app.register(multipart, {
    limits: {
      fileSize: 10 * 1024 * 1024,
      files: 2
    }
  });
  await app.register(fastifyStatic, {
  root: path.join(process.cwd(), "uploads"),
  prefix: "/uploads/",
  // Helmet sends `Cross-Origin-Resource-Policy: same-origin`, which stops the
  // frontend (app.ikwim.com) from showing these files in <img> tags. Loosen it
  // for uploads only; API responses keep the strict default.
  // The app's own pages may also show a PDF in a frame (a deposit slip, an expense's
  // document): helmet's SAMEORIGIN / frame-ancestors 'self' would leave the frame blank.
  setHeaders: (res) => {
    res.header("Cross-Origin-Resource-Policy", "cross-origin");
    res.removeHeader("X-Frame-Options");
    res.header("Content-Security-Policy", `default-src 'self'; script-src 'none'; object-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'self' ${config.CORS_ORIGIN.split(",").map((v) => v.trim()).join(" ")}`);
  },
});
  app.setErrorHandler(globalErrorHandler);
  // A trip shows the rig and driver it was raised with, not today's — see rig-snapshot.ts.
  app.addHook("preSerialization", async (_request, _reply, payload) => overlayRig(payload));
  app.get("/health", async () => success({ status: "ok" }));
  await app.register(authRoutes, { prefix: "/api/v1/auth" });
  await app.register(userRoutes, { prefix: "/api/v1/users" });
  await app.register(roleRoutes, { prefix: "/api/v1/roles" });
  await app.register(ItemsRoutes, { prefix: "/api/v1/items" });
  await app.register(ItemToleranceRateRoutes, { prefix: "/api/v1/item-tolerance-rates" });
  await app.register(moduleRoutes, { prefix: "/api/v1/modules" });
  await app.register(SupplierRoutes, { prefix: "/api/v1/suppliers" });
  await app.register(OrdersRoutes, { prefix: "/api/v1/orders" });
  await app.register(DeportsRoutes, { prefix: "/api/v1/deports" });
  await app.register(DepartmentRoutes, { prefix: "/api/v1/company-departments" });
  await app.register(OfficeRoutes, { prefix: "/api/v1/company-offices" });
  await app.register(RequisitionRoutes, { prefix: "/api/v1/requisitions" });
  await app.register(lubBayRoutes, { prefix: "/api/v1/lubbay" });
  await app.register(moduleApproverRoutes, { prefix: "/api/v1/module-approvers" });
  await app.register(approvalLinkRoutes, { prefix: "/api/v1/approval-links" });
  await app.register(walletDepositRoutes, { prefix: "/api/v1/wallet-deposits" });
  await app.register(clientInvoiceRoutes, { prefix: "/api/v1/client-invoices" });
  await app.register(fleetOrderRoutes, { prefix: "/api/v1/fleet-orders" });
  await app.register(expenseRoutes, { prefix: "/api/v1/expenses" });
  await app.register(stockAlertRoutes, { prefix: "/api/v1/stock-alerts" });
  await app.register(outOfSystemRoutes, { prefix: "/api/v1/out-of-system" });
  await app.register(cashReportRoutes, { prefix: "/api/v1/cash-reports" });
  await app.register(attendantLossRoutes, { prefix: "/api/v1/attendant-losses" });
  await app.register(cardApplicationRoutes, { prefix: "/api/v1/card-applications" });
  await app.register(noticeRoutes, { prefix: "/api/v1/notices" });
  await app.register(tankDipRoutes, { prefix: "/api/v1/tank-dips" });
  await app.register(pumpTestRoutes, { prefix: "/api/v1/pump-tests" });
  await app.register(pssReportRoutes, { prefix: "/api/v1/pss-reports" });
  await app.register(b2bClientRoutes, { prefix: "/api/v1/b2b-clients" });
  await app.register(quotationRoutes, { prefix: "/api/v1/quotations" });
  await app.register(b2bOrderRoutes, { prefix: "/api/v1/b2b-orders" });
  await app.register(paymentModeRoutes, { prefix: "/api/v1/payment-modes" });
  await app.register(TransporterRoutes, { prefix: "/api/v1/transporters" });
  await app.register(VehiclesRoutes, { prefix: "/api/v1/vehicles" });
  await app.register(DriversRoutes, { prefix: "/api/v1/drivers" });
  await app.register(CargoRoutes, { prefix: "/api/v1/cargo" });
  await app.register(CargoInvoiceRoutes, { prefix: "/api/v1/cargo-invoices" });
  await app.register(StockRoutes, { prefix: "/api/v1/stock" });
  await app.register(NominationsRoutes, { prefix: "/api/v1/nominations" });
  await app.register(PfiRoutes, { prefix: "/api/v1/pfi" });
  await app.register(T1ValidationRoutes, { prefix: "/api/v1/t1-validation" });
  await app.register(CentralStockRoutes, { prefix: "/api/v1/central-stock" });
  await app.register(CentralStockSalesRoutes, { prefix: "/api/v1/central-stock-sales" });
  await app.register(StockClearanceRoutes, { prefix: "/api/v1/stock-clearances" });
  await app.register(ClearanceAgentRoutes, { prefix: "/api/v1/clearing-agents" });
  await app.register(ClearanceTaxRoutes, { prefix: "/api/v1/clearance-taxes" });
  await app.register(ClearanceAuthorizerRoutes, { prefix: "/api/v1/clearance-authorizers" });
  await app.register(PssRoutes, { prefix: "/api/v1/sites" });
  await app.register(CuvesRoutes, { prefix: "/api/v1/cuves" });
  await app.register(FuelSalesRoutes, { prefix: "/api/v1/fuel-sales" });
  await app.register(ItemPricesRoutes, { prefix: "/api/v1/item-prices" });
  await app.register(ItemUnitsRoutes, { prefix: "/api/v1/item-units" });
  await app.register(CardTypesRoutes, { prefix: "/api/v1/card-types" });
  await app.register(MobileRoutes, { prefix: "/api/v1/mobile" });
  await app.register(MobileCardRoutes, { prefix: "/api/v1/mobile/cards" });
  await app.register(MobileTransactionRoutes, { prefix: "/api/v1/mobile/transactions" });
  await app.register(MobileCouponSaleRoutes, { prefix: "/api/v1/mobile/coupon-sales" });
  await app.register(PosTransactionRoutes, { prefix: "/api/v1/pos-transactions" });
  await app.register(PumpIndexRoutes, { prefix: "/api/v1/pump-indexes" });
  await app.register(MobilePumpIndexRoutes, { prefix: "/api/v1/mobile/pump-indexes" });
  await app.register(DashboardRoutes, { prefix: "/api/v1/dashboard" });
  await app.register(BackupRoutes, { prefix: "/api/v1/backups" });
  await app.register(CompanySettingsRoutes, { prefix: "/api/v1/company-settings" });
  await app.register(ClientCarsRoutes, { prefix: "/api/v1/client-cars" });
  await app.register(PumpRoutes, { prefix: "/api/v1/pumps" });
  await app.register(DisplayRoutes, { prefix: "/api/v1/displays" });
  await app.register(LegacyItemsRoutes, { prefix: "/api/v1/legacy-items" });
  await app.register(NozzlesRoutes, { prefix: "/api/v1/nozzles" });
  await app.register(ShiftsRoutes, { prefix: "/api/v1/shifts" });
  await app.register(StockOutOrdersRoutes, { prefix: "/api/v1/stock-out-orders" });
  await app.register(LocationRoutes, { prefix: "/api/v1/locations" });
  await app.register(FeeRoutes, { prefix: "/api/v1/fees" });
  await app.register(ParkingRoutes, { prefix: "/api/v1/parkings" });
  await app.register(VehicleLocationRoutes, { prefix: "/api/v1/vehicle-locations" });
  await app.register(CompanyAccountRoutes, { prefix: "/api/v1/company-accounts" });
  await app.register(ClientWalletRoutes, { prefix: "/api/v1/client-wallets" });
  await app.register(CardsRoutes, { prefix: "/api/v1/cards" });
  await app.register(ClientsRoutes, { prefix: "/api/v1/clients" });
  await app.register(DiscountRoutes, { prefix: "/api/v1/discounts" });
  await app.register(SubsidyRoutes, { prefix: "/api/v1/subsidies" });
  await app.register(SubsidyVehiclesRoutes, { prefix: "/api/v1/subsidy-vehicles" });
  await app.register(SubsidyTransactionsRoutes, { prefix: "/api/v1/subsidy-transactions" });
  await app.register(CouponPlanRoutes, { prefix: "/api/v1/coupon-plans" });
  await app.register(ClientCouponRoutes, { prefix: "/api/v1/client-coupons" });
  await app.register(CouponSaleRoutes, { prefix: "/api/v1/coupon-sales" });
  await app.register(SupplyChainReport, { prefix: "/api/v1/supply-chain-report" });
  await app.register(OperationsReport, { prefix: "/api/v1/supply-chain-report" });
  app.setNotFoundHandler((request, reply) => reply.code(404).send({ success: false, error: { statusCode: 404, code: "ROUTE_NOT_FOUND", message: `Route ${request.method} ${request.url} not found`, requestId: request.id } }));
  return app;
}
