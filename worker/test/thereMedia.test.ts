import { describe, expect, it } from "vitest";
import { getStoredMediaChunk, getStoredMediaManifest, storeImageContent } from "../src/thereMedia";

function makeMediaDb() {
  const media = new Map<string, Record<string, unknown>>();
  const chunks = new Map<string, string>();

  function statement(sql: string, args: unknown[] = []) {
    return {
      bind(...bound: unknown[]) {
        return statement(sql, bound);
      },
      async run() {
        if (/DELETE FROM there_media_chunks/.test(sql)) {
          const prefix = `${String(args[0])}:`;
          for (const key of [...chunks.keys()]) if (key.startsWith(prefix)) chunks.delete(key);
        } else if (/INSERT INTO there_media\s/.test(sql)) {
          media.set(String(args[0]), {
            message_id: args[0],
            media_kind: "image",
            mime_type: args[1],
            byte_length: args[2],
            sha256: args[3],
            chunk_count: args[4],
            status: "ready"
          });
        } else if (/INSERT INTO there_media_chunks/.test(sql)) {
          chunks.set(`${String(args[0])}:${Number(args[1])}`, String(args[2]));
        }
        return { meta: { changes: 1 } };
      },
      async first<T>() {
        if (/FROM there_media WHERE/.test(sql)) return (media.get(String(args[0])) ?? null) as T | null;
        if (/FROM there_media_chunks WHERE/.test(sql)) {
          const value = chunks.get(`${String(args[0])}:${Number(args[1])}`);
          return (value === undefined ? null : { base64_data: value }) as T | null;
        }
        return null;
      }
    };
  }

  return {
    prepare(sql: string) {
      return statement(sql);
    },
    async batch(statements: { run(): Promise<unknown> }[]) {
      return Promise.all(statements.map((entry) => entry.run()));
    }
  } as unknown as D1Database;
}

describe("there media archive", () => {
  it("stores a multi-part image and reconstructs every byte", async () => {
    const db = makeMediaDb();
    const source = new Uint8Array(300_000);
    for (let index = 0; index < source.length; index += 1) source[index] = index % 251;

    await storeImageContent(db, "line-image-1", source.buffer, "image/jpeg");

    const manifest = await getStoredMediaManifest(db, "line-image-1");
    expect(manifest).toMatchObject({
      kind: "image",
      mime_type: "image/jpeg",
      byte_length: source.length,
      chunk_count: 2,
      download_path: "/there/bridge/media/line-image-1"
    });
    expect(manifest?.sha256).toMatch(/^[0-9a-f]{64}$/);

    const first = await getStoredMediaChunk(db, "line-image-1", 0);
    const second = await getStoredMediaChunk(db, "line-image-1", 1);
    expect(first?.byteLength).toBe(256 * 1024);
    expect(second?.byteLength).toBe(source.length - 256 * 1024);
    expect(new Uint8Array([...(first ?? []), ...(second ?? [])])).toEqual(source);
  });
});
