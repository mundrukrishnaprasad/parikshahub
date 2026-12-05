import {
  CreateBucketCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client
} from "@aws-sdk/client-s3";
import type { Readable } from "node:stream";

export interface ObjectStoreConfig {
  endpoint: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
  region: string;
  forcePathStyle: boolean;
}

export interface StoredObject {
  body: Readable;
  contentType?: string;
  contentLength?: number;
}

/**
 * Thin wrapper over S3. Sheet images and admit-card PDFs live here, never in
 * PostgreSQL. The local S3Mock endpoint is path-style and accepts any
 * credentials, which keeps the Docker setup small.
 */
export class ObjectStore {
  readonly bucket: string;
  private readonly client: S3Client;

  constructor(config: ObjectStoreConfig) {
    this.bucket = config.bucket;
    this.client = new S3Client({
      endpoint: config.endpoint,
      region: config.region,
      forcePathStyle: config.forcePathStyle,
      credentials: {
        accessKeyId: config.accessKey,
        secretAccessKey: config.secretKey
      }
    });
  }

  async ensureBucket(): Promise<void> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch {
      try {
        await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
      } catch (error) {
        const name = error instanceof Error ? error.name : "";
        if (!name.includes("BucketAlready")) {
          console.warn(
            `[s3] could not create bucket ${this.bucket}:`,
            error instanceof Error ? error.message : error
          );
        }
      }
    }
  }

  async put(
    key: string,
    body: Buffer | string,
    contentType = "application/octet-stream"
  ): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType
      })
    );
  }

  async get(key: string): Promise<StoredObject> {
    const result = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: key })
    );
    if (!result.Body) {
      throw new Error(`Object ${key} has no body`);
    }
    return {
      body: result.Body as Readable,
      ...(result.ContentType ? { contentType: result.ContentType } : {}),
      ...(result.ContentLength !== undefined
        ? { contentLength: result.ContentLength }
        : {})
    };
  }

  async getBuffer(key: string): Promise<Buffer> {
    const object = await this.get(key);
    const chunks: Buffer[] = [];
    for await (const chunk of object.body) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
    }
    return Buffer.concat(chunks);
  }

  async exists(key: string): Promise<boolean> {
    try {
      await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key })
      );
      return true;
    } catch {
      return false;
    }
  }
}
