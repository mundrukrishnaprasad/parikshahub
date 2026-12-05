import { createPlatformContext, startService } from "@parikshahub/platform";
import { createNotificationsApp, startNotificationSubscriptions } from "./app.js";

const context = await createPlatformContext();
await startNotificationSubscriptions(context);
const app = createNotificationsApp({
  prisma: context.prisma,
  bus: context.bus,
  clock: context.clock
});

startService({
  name: "notifications",
  app,
  port: Number(process.env.NOTIFICATIONS_PORT ?? 4104),
  close: () => context.close()
});
