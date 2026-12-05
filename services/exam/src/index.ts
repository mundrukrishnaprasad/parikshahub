import { createPlatformContext, startService } from "@parikshahub/platform";
import { createExamApp, startExamSubscriptions } from "./app.js";

const context = await createPlatformContext();
await startExamSubscriptions(context);
const app = createExamApp({
  prisma: context.prisma,
  bus: context.bus,
  store: context.store,
  clock: context.clock
});

startService({
  name: "exam",
  app,
  port: Number(process.env.EXAM_PORT ?? 4102),
  close: () => context.close()
});
