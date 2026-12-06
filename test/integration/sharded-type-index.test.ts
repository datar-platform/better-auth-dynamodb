import { ScanCommand } from "@aws-sdk/lib-dynamodb";
import { betterAuth } from "better-auth";
import { getAuthTables } from "better-auth/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  assignSlots,
  createSingleTableStore,
  deriveIndexMap,
  DynamoDBAdapterError,
  dynamoAdapter,
  ensureSchema,
  type DynamoStore,
} from "../../src/index";
import { startDynamoLocal, type DynamoLocal } from "../support/dynamodb-local";

const TABLE = `better-auth-shards-${process.pid}`;
const OPTIONS = { secret: "x".repeat(32) } as const;

let dynamo: DynamoLocal;

describe("sharded byType index against real DynamoDB", () => {
  let sharded: DynamoStore;
  let plain: DynamoStore;

  beforeAll(async () => {
    dynamo = await startDynamoLocal();
    const indexMap = deriveIndexMap(getAuthTables(OPTIONS));
    await ensureSchema({
      client: dynamo.client,
      tableName: TABLE,
      lookupSlots: assignSlots(indexMap).maxSlots,
    });
    // Small pages force the cursor to cross real page and shard boundaries.
    sharded = createSingleTableStore({
      tableName: TABLE,
      documentClient: dynamo.documentClient,
      indexMap,
      typeShards: 4,
      pageSize: 7,
    });
    plain = createSingleTableStore({
      tableName: TABLE,
      documentClient: dynamo.documentClient,
      indexMap,
      pageSize: 7,
    });
  }, 180_000);

  afterAll(async () => {
    await dynamo?.stop();
  });

  const drain = async (s: DynamoStore, model: string) => {
    const ids: string[] = [];
    let cursor: unknown;
    do {
      const page = await s.listByType({ model, cursor });
      ids.push(...page.items.map((i) => String(i.id)));
      cursor = page.cursor;
    } while (cursor);
    return ids;
  };

  it("lists and counts every row exactly once across shards and pages", async () => {
    for (let i = 0; i < 60; i++) {
      await sharded.put("session", {
        id: `s_${i}`,
        token: `tok_${i}`,
        userId: "u_1",
        createdAt: new Date(2026, 0, 1, 0, 0, i).toISOString(),
      });
    }
    const ids = await drain(sharded, "session");
    expect(ids).toHaveLength(60);
    expect(new Set(ids).size).toBe(60);
    expect(await sharded.count!({ model: "session" })).toBe(60);
  }, 60_000);

  it("keeps lookups, updates and deletes working", async () => {
    const found = await sharded.queryIndex({
      model: "session",
      index: "by_token",
      key: { token: "tok_5" },
    });
    expect(found.items).toHaveLength(1);
    await sharded.update("session", "s_5", { userId: "u_2" });
    expect((await sharded.getById("session", "s_5"))!.userId).toBe("u_2");
    await sharded.deleteById("session", "s_5");
    expect(await sharded.count!({ model: "session" })).toBe(59);
    expect(await drain(sharded, "session")).toHaveLength(59);
  }, 60_000);

  it("leaves the default single-partition behaviour unchanged", async () => {
    for (let i = 0; i < 15; i++) {
      await plain.put("account", {
        id: `a_${i}`,
        userId: "u_1",
        accountId: `acc_${i}`,
        providerId: "p",
        createdAt: new Date(2026, 0, 1, 0, 0, i).toISOString(),
      });
    }
    expect(await drain(plain, "account")).toHaveLength(15);
    expect(await plain.count!({ model: "account" })).toBe(15);
  }, 60_000);

  it("turns on over a populated table without a migration", async () => {
    // Rows written before sharding was enabled live under the bare model name.
    for (let i = 0; i < 12; i++) {
      await plain.put("verification", {
        id: `v_old_${i}`,
        identifier: `old_${i}`,
        value: "x",
        createdAt: new Date(2026, 0, 1, 0, 0, i).toISOString(),
      });
    }
    // Same table, sharding now on.
    for (let i = 0; i < 20; i++) {
      await sharded.put("verification", {
        id: `v_new_${i}`,
        identifier: `new_${i}`,
        value: "x",
        createdAt: new Date(2026, 0, 2, 0, 0, i).toISOString(),
      });
    }
    let ids = await drain(sharded, "verification");
    expect(ids).toHaveLength(32);
    expect(new Set(ids).size).toBe(32);
    expect(await sharded.count!({ model: "verification" })).toBe(32);

    // Writing a legacy row moves it to a shard: still listed once, not twice.
    await sharded.update("verification", "v_old_3", { value: "y" });
    ids = await drain(sharded, "verification");
    expect(ids.filter((id) => id === "v_old_3")).toHaveLength(1);
    expect(ids).toHaveLength(32);
    expect(await sharded.count!({ model: "verification" })).toBe(32);

    await sharded.deleteById("verification", "v_old_0");
    expect(await sharded.count!({ model: "verification" })).toBe(31);
  }, 60_000);

  it("works through dynamoAdapter and Better Auth with typeShards set", async () => {
    const auth = betterAuth({
      secret: "y".repeat(32),
      emailAndPassword: { enabled: true },
      database: dynamoAdapter({
        tableName: TABLE,
        documentClient: dynamo.documentClient,
        typeShards: 4,
      }),
    });
    for (let i = 0; i < 12; i++) {
      const email = `shard-${i}-${Date.now()}@example.com`;
      await auth.api.signUpEmail({
        body: { email, password: "correct-horse-battery", name: `U${i}` },
      });
      const res = await auth.api.signInEmail({
        body: { email, password: "correct-horse-battery" },
        asResponse: true,
      });
      expect(res.status).toBe(200);
    }
    const scan = await dynamo.documentClient.send(
      new ScanCommand({ TableName: TABLE }),
    );
    const sessionPartitions = new Set(
      (scan.Items ?? [])
        .map((r) => String(r.__ba_tpk ?? ""))
        .filter((p) => p.startsWith("session#")),
    );
    expect(sessionPartitions.size).toBeGreaterThan(1);
  }, 120_000);

  it("handles typeShards above default maxPages without tripping maxPages on empty or populated models", async () => {
    const highTable = `${TABLE}-high`;
    const indexMap = deriveIndexMap(getAuthTables(OPTIONS));
    await ensureSchema({
      client: dynamo.client,
      tableName: highTable,
      lookupSlots: assignSlots(indexMap).maxSlots,
    });

    const adapter = dynamoAdapter({
      tableName: highTable,
      documentClient: dynamo.documentClient,
      typeShards: 32,
      unsafeAllowScan: true,
    })(OPTIONS);

    // Empty model: 33 partitions (legacy + 32 shards), default maxPages = 25.
    const rawStore = createSingleTableStore({
      tableName: highTable,
      documentClient: dynamo.documentClient,
      indexMap,
      typeShards: 32,
    });
    const emptyPage = await rawStore.listByType({ model: "verification" });
    expect(emptyPage).toEqual({ items: [], cursor: undefined });
    expect(await adapter.count({ model: "verification" })).toBe(0);
    expect(await adapter.findMany({ model: "verification" })).toEqual([]);

    // Populated model spread across >25 shards still drains and counts cleanly.
    for (let i = 0; i < 60; i++) {
      await rawStore.put("verification", {
        id: `v_high_${i}`,
        identifier: `hi_${i}`,
        value: "ok",
        createdAt: new Date(2026, 0, 3, 0, 0, i).toISOString(),
      });
    }
    const all = await adapter.findMany({ model: "verification", limit: 100 });
    expect(all).toHaveLength(60);
    expect(await adapter.count({ model: "verification" })).toBe(60);
  }, 60_000);

  it("still enforces maxPages when a sharded count genuinely overflows the cap", async () => {
    const indexMap = deriveIndexMap(getAuthTables(OPTIONS));
    const tight = createSingleTableStore({
      tableName: TABLE,
      documentClient: dynamo.documentClient,
      indexMap,
      typeShards: 4,
      maxPages: 1,
      pageSize: 2,
    });
    // `session` already has >50 rows across 4 shards, so pageSize=2 needs ~30 pages (> 1 + 4).
    await expect(tight.count!({ model: "session" })).rejects.toThrow(
      DynamoDBAdapterError,
    );
  }, 60_000);

  it("keeps existing rows visible when raising typeShards further (1 -> 4 -> 8)", async () => {
    const indexMap = deriveIndexMap(getAuthTables(OPTIONS));
    const raised = createSingleTableStore({
      tableName: TABLE,
      documentClient: dynamo.documentClient,
      indexMap,
      typeShards: 8,
      pageSize: 7,
    });
    // `verification` currently has 31 rows across legacy + 4 shards.
    for (let i = 0; i < 10; i++) {
      await raised.put("verification", {
        id: `v_eight_${i}`,
        identifier: `eight_${i}`,
        value: "z",
        createdAt: new Date(2026, 0, 4, 0, 0, i).toISOString(),
      });
    }
    const ids = await drain(raised, "verification");
    expect(ids).toHaveLength(41);
    expect(new Set(ids).size).toBe(41);
    expect(await raised.count!({ model: "verification" })).toBe(41);
  }, 60_000);
});
