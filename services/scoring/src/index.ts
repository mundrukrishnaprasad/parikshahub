import { createPlatformContext, startService } from "@parikshahub/platform";
import { createScoringApp, startScoringSubscriptions } from "./app.js";

const context = await createPlatformContext();
await startScoringSubscriptions(context);
const app = createScoringApp({
  prisma: context.prisma,
  bus: context.bus,
  clock: context.clock
});

startService({
  name: "scoring",
  app,
  port: Number(process.env.SCORING_PORT ?? 4103),
  close: () => context.close()
});
