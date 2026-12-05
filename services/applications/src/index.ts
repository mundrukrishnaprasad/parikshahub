import { createPlatformContext, startService } from "@parikshahub/platform";
import { createApplicationsApp } from "./app.js";

const context = await createPlatformContext();
const app = createApplicationsApp({
  prisma: context.prisma,
  bus: context.bus,
  clock: context.clock
});

startService({
  name: "applications",
  app,
  port: Number(process.env.APPLICATIONS_PORT ?? 4101),
  close: () => context.close()
});
