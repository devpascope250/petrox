import { describe, expect, it } from "vitest";
import { copiedRigSearch, overlayRig } from "../src/shared/trips/rig-snapshot.js";

describe("overlayRig", () => {
  it("lays a trip's copy over the live truck and driver, keeping number types and the live phone", () => {
    const row = overlayRig({
      rigPlate: "RAX100A", rigTrailer: "TR-1", rigCapacity: "36000", rigDriverName: "Invented Driver",
      rigTransporterId: "t-old", rigTransporterName: "Old Haulage",
      driverVehicle: {
        vechile: { platNumber: "RAX999Z", trailerNumber: "TR-9", tankCapacity: 1, transport: { id: "t-new", name: "New" } },
        driver: { names: "Renamed", phone: "0700000000" },
      },
    });
    expect(row.driverVehicle.vechile).toEqual({ platNumber: "RAX100A", trailerNumber: "TR-1", tankCapacity: 36000, transport: { id: "t-old", name: "Old Haulage" } });
    expect(row.driverVehicle.driver).toEqual({ names: "Invented Driver", phone: "0700000000" });
  });

  it("adds no keys the select did not ask for", () => {
    const row = overlayRig({ rigPlate: "RAX100A", rigModel: "Old model", dVehicle: { vechile: { platNumber: "X" } } });
    expect(row.dVehicle.vechile).toEqual({ platNumber: "RAX100A" });
  });

  it("reads live while a row has no copy, and lets a parking row borrow its trip's", () => {
    expect(overlayRig({ rigPlate: null, driverVehicle: { vechile: { platNumber: "LIVE" } } }).driverVehicle.vechile.platNumber).toBe("LIVE");
    expect(overlayRig({ nomination: { rigPlate: "TRIP" }, driverVehicle: { vechile: { platNumber: "LIVE" } } }).driverVehicle.vechile.platNumber).toBe("TRIP");
  });

  it("walks nested lists", () => {
    const page = overlayRig({ data: { items: [{ nomination: { rigPlate: "A1", driverVehicle: { vechile: { platNumber: "B" } } } }] } });
    expect(page.data.items[0]!.nomination.driverVehicle.vechile.platNumber).toBe("A1");
  });
});

describe("copiedRigSearch", () => {
  it("matches a written rig as both halves", () => {
    expect(copiedRigSearch(" RAX100A / TR-1 ")).toEqual([{ rigPlate: { contains: "RAX100A" }, rigTrailer: { contains: "TR-1" } }]);
  });
  it("matches a lone term against plate, trailer, truck number and driver", () => {
    expect(copiedRigSearch("RAX")).toHaveLength(4);
  });
});
