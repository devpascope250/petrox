import "dotenv/config";
import { PrismaClient } from "../prisma/generated/prisma/client.js";
const db = new PrismaClient();
const t = await db.$queryRawUnsafe<Array<{ t: string }>>("SELECT table_name t FROM information_schema.tables WHERE table_schema='ikwim_old' AND (table_name LIKE '%temp%' OR table_name LIKE '%tmp%' OR table_name LIKE '%cart%' OR table_name LIKE '%order%' OR table_name LIKE '%po%') ORDER BY table_name");
console.log(t.map((x) => x.t).join(", "));
await db.$disconnect();
