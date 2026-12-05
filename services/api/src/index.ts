import { createPlatformContext, startService } from "@parikshahub/platform";
import { createGatewayApp } from "./app.js";
import { closeResultCache } from "./resultCache.js";

const context = await createPlatformContext();
const app = createGatewayApp({
  prisma: context.prisma,
  bus: context.bus,
  clock: context.clock,
  store: context.store
});

startService({
  name: "gateway",
  app,
  port: Number(process.env.API_PORT ?? 4000),
  close: async () => {
    await closeResultCache();
    await context.close();
  }
});
