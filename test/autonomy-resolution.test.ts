import { describe, expect, it } from "vitest";
import { dispatch } from "../src/rest/router.js";
import {
  baseStore,
  BIN,
  BUYER,
  CONTRACT,
  ORG,
  SERVICE,
  SERVICE_NAME,
  fake1C,
  id,
} from "./support/fake-1c.js";

const counterparties = "Catalog_Контрагенты";

function fixture(extra: Record<string, unknown>[] = []) {
  const store = baseStore();
  store[counterparties]!.push(...extra);
  const f = fake1C({ store });
  const find = (findEntity: string) =>
    dispatch(
      { channel: "http", conn: f.conn },
      {
        method: "POST",
        path: "/v1/prepare",
        body: { target: "counterparties", findEntity },
      },
    );
  return { f, find };
}

describe("REST prepare entity discovery", () => {
  it("looks up an explicitly supplied tax ID exactly, without a name fallback", async () => {
    const { f, find } = fixture();
    const exact = await find(`название с опечаткой, БИН ${BIN}`);
    expect(exact.status).toBe(200);
    expect(exact.body).toMatchObject({
      resolution: {
        status: "resolved",
        entity: { id: BUYER, bin: BIN },
      },
    });
    expect(f.gets.filter((path) => path.startsWith(counterparties))).toHaveLength(1);
    const missing = await find("Tradespace БИН 999999999999");
    expect(missing.body).toMatchObject({ resolution: { status: "not_found", candidates: [] } });
    expect(f.gets.filter((path) => path.startsWith(counterparties))).toHaveLength(2);
    expect(f.posts).toHaveLength(0);
    expect(f.patches).toHaveLength(0);
  });

  it("excludes deleted entities, preserves ambiguity and separates candidates from links", async () => {
    const { find } = fixture([
      { Ref_Key: id(401), Description: "ТОО Альфа", ИдентификационныйКодЛичности: BIN, DeletionMark: false },
      {
        Ref_Key: id(402),
        Description: "ТОО Альфа Склад",
        ИдентификационныйКодЛичности: BIN,
        DeletionMark: true,
      },
    ]);
    const duplicate = await find(BIN);
    expect(duplicate.body).toMatchObject({ resolution: { status: "choose" } });
    expect(duplicate.body).not.toHaveProperty("resolution.entity");
    expect(JSON.stringify(duplicate.body)).not.toContain(id(402));
    const similar = await find("Альфа");
    expect(similar.body).toMatchObject({ resolution: { status: "choose" } });
    expect(similar.body).not.toHaveProperty("resolution.entity");
    expect(JSON.stringify(similar.body)).not.toContain(id(402));
    const deleted = await find(id(402));
    expect(deleted.body).toMatchObject({ resolution: { status: "not_found" } });
  });
  it("rejects malformed input before any catalog data is read", async () => {
    const { f } = fixture();
    const wrongType = await dispatch(
      { channel: "http", conn: f.conn },
      {
        method: "POST",
        path: "/v1/prepare",
        body: { target: "counterparties", findEntity: true },
      },
    );
    expect(wrongType.status).toBe(422);
    expect(wrongType.body).toMatchObject({ code: "invalid_value", field: "findEntity" });
    const twoIds = await dispatch(
      { channel: "http", conn: f.conn },
      {
        method: "POST",
        path: "/v1/prepare",
        body: { target: "counterparties", findEntity: `${BIN}, 999999999999` },
      },
    );
    expect(twoIds.status).toBe(422);
    expect(twoIds.body).toMatchObject({ code: "invalid_value", field: "findEntity" });
    expect(f.gets.filter((path) => path.startsWith(counterparties))).toHaveLength(0);
    expect(f.posts).toHaveLength(0);
  });
  it("distinguishes active nomenclature items from folders and deleted entries", async () => {
    const store = baseStore();
    store.Catalog_Номенклатура!.push(
      {
        ...store.Catalog_Номенклатура![0],
        Ref_Key: id(431),
        DeletionMark: true,
      },
      {
        ...store.Catalog_Номенклатура![0],
        Ref_Key: id(432),
        IsFolder: true,
      },
    );
    const f = fake1C({ store });
    const find = (findEntity: string) =>
      dispatch(
        { channel: "http", conn: f.conn },
        {
          method: "POST",
          path: "/v1/prepare",
          body: { target: "items", findEntity },
        },
      );
    expect((await find(SERVICE_NAME)).body).toMatchObject({
      resolution: { status: "resolved", entity: { id: SERVICE, kind: "service" } },
    });
    for (const ref of [id(431), id(432)])
      expect((await find(ref)).body).toMatchObject({ resolution: { status: "not_found" } });
  });

  it("requires and checks both active contract scope links", async () => {
    const store = baseStore();
    const contracts = store.Catalog_ДоговорыКонтрагентов!;
    contracts.push(
      { ...contracts[0], Ref_Key: id(441), Организация_Key: id(442) },
      { ...contracts[0], Ref_Key: id(443), Owner_Key: id(444) },
      { ...contracts[0], Ref_Key: id(445), DeletionMark: true },
    );
    const f = fake1C({ store });
    const find = (findEntity: string, owner = BUYER, organization = ORG) =>
      dispatch(
        { channel: "http", conn: f.conn },
        {
          method: "POST",
          path: "/v1/prepare",
          body: { target: "contracts", findEntity, owner, organization },
        },
      );
    expect((await find("Договор б/н")).body).toMatchObject({
      resolution: { status: "resolved", entity: { id: CONTRACT } },
    });
    for (const ref of [id(441), id(443), id(445)])
      expect((await find(ref)).body).toMatchObject({ resolution: { status: "not_found" } });
    expect((await find("Договор б/н", "владелец")).body).toMatchObject({
      code: "invalid_value",
      field: "owner",
    });
    expect((await find("Договор б/н", BUYER, "организация")).body).toMatchObject({
      code: "invalid_value",
      field: "organization",
    });
    expect(f.posts).toHaveLength(0);
  });
});
