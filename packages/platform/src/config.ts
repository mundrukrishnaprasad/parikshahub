import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "dotenv";
import { z } from "zod";

const moduleDirectory = dirname(fileURLToPath(import.meta.url));

// Load the monorepo .env first, then a service-local .env if one exists.
// Environment variables already present in the process always win.
config({ path: resolve(moduleDirectory, "../../../.env") });
config();

const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z
    .string()
    .default("postgresql://pariksha:pariksha@127.0.0.1:5432/parikshahub?schema=public"),
  RABBITMQ_URL: z.string().default("amqp://pariksha:pariksha@127.0.0.1:5672"),
  BUS_MODE: z.enum(["memory", "rabbitmq"]).default("memory"),
  REDIS_URL: z.string().default("redis://127.0.0.1:6379"),
  S3_ENDPOINT: z.string().default("http://127.0.0.1:9090"),
  S3_BUCKET: z.string().default("parikshahub"),
  S3_ACCESS_KEY: z.string().default("foo"),
  S3_SECRET_KEY: z.string().default("bar"),
  S3_REGION: z.string().default("us-east-1"),
  S3_FORCE_PATH_STYLE: z.coerce.boolean().default(true),
  AUTH_SECRET: z.string().default("dev-auth-secret-change-me"),
  INTERNAL_TOKEN: z.string().default("dev-internal-token"),
  ADMIT_CARD_SECRET: z.string().default("dev-admit-card-secret"),
  DEMO_PASSWORD: z.string().default("pariksha123"),
  API_PORT: z.coerce.number().int().default(4000),
  APPLICATIONS_PORT: z.coerce.number().int().default(4101),
  EXAM_PORT: z.coerce.number().int().default(4102),
  SCORING_PORT: z.coerce.number().int().default(4103),
  NOTIFICATIONS_PORT: z.coerce.number().int().default(4104),
  SIMULATOR_PORT: z.coerce.number().int().default(4200),
  WORKER_PORT: z.coerce.number().int().default(4300),
  PUBLIC_BASE_URL: z.string().default("http://127.0.0.1:4000"),
  WEB_ORIGIN: z.string().default("http://127.0.0.1:5173"),
  APPLICATIONS_URL: z.string().default("http://127.0.0.1:4101"),
  EXAM_URL: z.string().default("http://127.0.0.1:4102"),
  SCORING_URL: z.string().default("http://127.0.0.1:4103"),
  NOTIFICATIONS_URL: z.string().default("http://127.0.0.1:4104"),
  SIMULATOR_URL: z.string().default("http://127.0.0.1:4200"),
  OUTBOX_INTERVAL_MS: z.coerce.number().int().default(500),
  WORKER_KINDS: z.string().default("admitcard,notification,department,allocation,scoring,scan"),
  INLINE_WORKERS: z.coerce.boolean().default(false)
});

export const env = EnvSchema.parse(process.env);
export type Env = z.infer<typeof EnvSchema>;
