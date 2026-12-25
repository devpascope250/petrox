import { sortedBy } from "../../shared/pagination/sorting.js";
import { Prisma, type PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { paginationArgs } from "../../shared/pagination/index.js";
import { rigSearch } from "../../shared/search/index.js";
import { BusinessError, NotFoundError } from "../../utils/errors.js";
import { CreateDriverSchema, type DriverListQuery } from "./deriver.schema.js";
export class DriverRepository {
  constructor(private db: PrismaClient) {}

  /**
   * Drivers with their active trucks. Each truck carries its tank capacity and
   * how much is already nominated on it but not yet delivered — the same rule
   * nominations enforce — so a form can show the space left before submitting.
   */
  async list(query: DriverListQuery) {
    const where = this.matching(query.search, query.status, query.transporterId);
    const [drivers, total] = await this.db.$transaction([
      this.db.driver.findMany({
      where,
      ...paginationArgs(query),
      /*
       * The id breaks the tie, and has to.
       *
       * `createdAt` alone is not a total order: a bulk import writes many
       * drivers in the same millisecond, and MySQL is then free to order those
       * rows differently between queries — so the same driver could appear on
       * two pages while another appeared on none.
       */
      orderBy: sortedBy("Driver", query, [{ createdAt: "desc" }, { id: "asc" }]),
      select: {
        id: true,
       names: true,
       lisence: true,
       passport: true,
       phone: true,
       status: true,
       createdAt: true,
       transporterId: true,
       // The company the driver works for, shown on the list.
       transport: { select: { id: true, name: true } },
       vehicles: {
         where: {
          status: "active"
         },
         select: {
          id: true,
          vechile: {
            select: {
              id: true,
              platNumber: true,
              model: true,
              status: true,
              tankCapacity: true,
              // A truck is known by its body and trailer numbers as much as by
              // its plate, and a nomination is searched for by all three.
              truckNumber: true,
              trailerNumber: true,
            }
          },
          /*
           * What this truck is already carrying: nominated and not yet
           * delivered. Their quantities make `nominatedQuantity`, and the rows
           * themselves are listed when a nomination is being raised — a clerk
           * filling a tank needs to see what is already on it, not only how
           * many litres it adds up to.
           *
           * Few rows by nature: a truck has one load at a time, two while one
           * is being added to.
           */
          nominations: {
            where: { timeLine: { none: { timeLineStatus: { status: "stockReceived" } } } },
            orderBy: { createdAt: "desc" },
            select: {
              id: true,
              ambQuantity: true,
              destination: true,
              expectedLoadingDate: true,
              nominationVessels: {
                orderBy: { createdAt: "asc" },
                select: {
                  ambQuantity: true,
                  stock: {
                    select: {
                      item: { select: { name: true } },
                      cargo: { select: { vesselName: true, blRef: true } },
                    },
                  },
                },
              },
            },
          },
         }
       }
      },
      }),
      // The same `where`: a total counted over everything would page a
      // search result into pages that are mostly empty.
      this.db.driver.count({ where })
    ]);
    const items = drivers.map((driver) => ({
      ...driver,
      vehicles: driver.vehicles.map(({ nominations, vechile, ...assignment }) => {
        const tankCapacity = Number(vechile.tankCapacity);
        const nominatedQuantity = nominations.reduce((sum, row) => sum + Number(row.ambQuantity), 0);
        return {
          ...assignment,
          vechile: { ...vechile, tankCapacity },
          /** Nominated on this truck and not yet delivered. */
          nominatedQuantity,
          /** What still fits in the tank. */
          availableCapacity: Math.max(0, tankCapacity - nominatedQuantity),
          /** Those same loads, to be listed rather than only totalled. */
          nominations: nominations.map((row) => ({
            id: row.id,
            destination: row.destination,
            expectedLoadingDate: row.expectedLoadingDate,
            ambQuantity: Number(row.ambQuantity),
            vessels: row.nominationVessels.map((line) => ({
              ambQuantity: Number(line.ambQuantity),
              itemName: line.stock.item.name,
              vesselName: line.stock.cargo?.vesselName ?? null,
              blRef: line.stock.cargo?.blRef ?? null,
            })),
          })),
        };
      }),
    }));
    return [items, total] as const;
  }

  /**
   * What a typed search matches: the driver, the documents he is known by, and
   * the company he drives for — the same things the page shows in its columns,
   * so a search for what is on screen finds it.
   *
   * MySQL compares these columns case-insensitively by its own collation, so
   * no `mode` is needed (and Prisma's MySQL connector does not take one).
   */
  private matching(search?: string, status?: "active" | "inactive", transporterId?: string): Prisma.DriverWhereInput {
    const term = search?.trim();
    return {
      ...(status ? { status } : {}),
      ...(transporterId ? { transporterId } : {}),
      ...(term
        ? {
            OR: [
              { names: { contains: term } },
              { phone: { contains: term } },
              { lisence: { contains: term } },
              { passport: { contains: term } },
              { transport: { is: { name: { contains: term } } } },
              /*
               * The trucks assigned to him. A driver is very often looked up
               * by the vehicle rather than by his own name — "who is on
               * RAB 123 F" — and a trailer number is what is written on the
               * paperwork at the depot.
               */
              ...rigSearch(term, (vechile) => ({ vehicles: { some: { vechile } } })),
            ],
          }
        : {}),
    };
  }

  create(data: CreateDriverSchema) {
    return this.db.driver.create({
      data: {
        lisence: data.lisence,
        names: data.names,
        passport: data.paassport,
        phone: data.phone,
        transporterId: data.transporterId,
        status: "active",
      },
    });
  }

  async update(id: string, data: CreateDriverSchema) {
    const driver = await this.find(id);
    if (!driver) throw new NotFoundError();
    // A driver only drives his transporter's trucks. Moving him to another
    // ends his pairing with this one's truck — his past trips keep it, with
    // their own copy of the rig — unless that truck is out on a loading order.
    const split = driver.transporterId === data.transporterId ? [] : await this.db.driverVehicles.findMany({
      where: { driverId: id, status: { not: "inactive" }, vechile: { transporterId: { not: data.transporterId } } },
      select: { id: true, status: true, vechile: { select: { platNumber: true, trailerNumber: true } } },
    });
    const busy = split.find((pairing) => pairing.status === "occupied");
    if (busy) {
      throw new BusinessError("DRIVER_ON_LOADING_ORDER",
        `This driver is on a pending loading order with ${busy.vechile.platNumber}/${busy.vechile.trailerNumber}; finish or cancel it before moving the driver to another transporter.`);
    }
    // One step: a refused edit must not leave the pairing ended.
    return await this.db.$transaction(async (tx) => {
      if (split.length) {
        await tx.driverVehicles.updateMany({ where: { id: { in: split.map((p) => p.id) } }, data: { status: "inactive" } });
      }
      return await tx.driver.update({
        where: { id: id },
        data: {
          lisence: data.lisence,
          passport: data.paassport,
          names: data.names,
          phone: data.phone,
          transporterId: data.transporterId
        },
      });
    });
  }

  async changeStatus(id: string) {
    const driver = await this.find(id);
    if (!driver) throw new NotFoundError();
    return await this.db.driver.update({
      where: { id },
      data: { status: driver.status === "active" ? "inactive" : "active" },
    });
  }

  find(id: string) {
    return this.db.driver.findUnique({ where: { id } });
  }

  async getAllVehiclesByid(id: string) {
    return await this.db.driverVehicles.findMany({where: {driverId: id, status: "active"}});
  }

  /** A driver only drives the trucks of the transporter he works for. */
  async assignVehicles(vehicleId: string, driverId: string) {
    const [driver, vehicle] = await Promise.all([
      this.db.driver.findUnique({ where: { id: driverId }, select: { transporterId: true, transport: { select: { name: true } } } }),
      this.db.vehicle.findUnique({ where: { id: vehicleId }, select: { transporterId: true, platNumber: true } }),
    ]);
    if (!driver) throw new NotFoundError("Driver");
    if (!vehicle) throw new NotFoundError("Vehicle");
    if (vehicle.transporterId !== driver.transporterId) {
      throw new BusinessError("VEHICLE_OTHER_TRANSPORTER",
        `${vehicle.platNumber} does not belong to ${driver.transport?.name ?? "the driver's transporter"}`, 422);
    }
    const vehicles = await this.getAllVehiclesByid(driverId);
    return await this.db.$transaction( async(tx) => {
      if(vehicles.length > 0) {
        const veh = vehicles.find((vh) => vh.status === "active");
        if(!veh) {
          return vehicles[0]
          }
          await tx.driverVehicles.updateMany({where: {vehicleId: vehicleId}, data: {status: "inactive"}})
          await tx.driverVehicles.updateMany({where: {driverId: driverId}, data: {status: "inactive"}})
      }

      if (await tx.vehicle.findFirst({where: {id: vehicleId, status: "inactive"}})) throw new BusinessError("400", "This vehicle is In Inactive mode")
      
     return await tx.driverVehicles.create({
      data: {
        driverId: driverId,
        vehicleId: vehicleId,
        status: "active"
      },
      select: {
        id: true,
        status:true,
        driver: {
          select: {
            id: true,
            names: true,
            lisence: true
          }
        },
        vechile: {
          select: {
            id: true,
            platNumber: true,
            model: true
          }
        }
      }
    })
    });  
  }
}
