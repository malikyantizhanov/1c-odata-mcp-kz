/** A GUID has a meaning only within the catalog published by the row schema. */
import { describe, expect, it } from "vitest";
import { MemoryOperationStore } from "../src/core/operation-store.js";
import { dispatch } from "../src/rest/router.js";
import { baseStore, fake1C, id, ORG, type Row } from "./support/fake-1c.js";

const tax = "Document_РасчетНалоговПриПоступленииАктивовУслуг";
const income = "Document_РегистрацияПрочихДоходовВЦеляхНалогообложения";
const parties = "Catalog_Контрагенты",
  persons = "Catalog_ФизическиеЛица";
const cp = id(770),
  person = id(771),
  ref = id(799);
const field = "ФизЛицо",
  key = field + "_Key",
  type = field + "_Type";
const date = "2027-03-21",
  period = "2027-03-01T00:00:00";
const active = (guid: string) => ({
  Ref_Key: guid,
  Description: "Тестовая запись",
  DeletionMark: false,
  IsFolder: false,
});

function fixture(target: string | null) {
  const es = target ? tax : income;
  const table = target ? "ИсчисленныйИПН" : "СведенияОДоходах";
  const resource = target ? "asset-receipt-tax-calculations" : "other-taxable-income";
  const path = "/v1/documents/" + resource;
  const store = baseStore();
  store[es] = [];
  store[parties] = [active(cp)];
  store[persons] = [active(person)];
  const rowSet = es + "_" + table;
  const properties = (fields: Record<string, string>) =>
    Object.entries(fields).map(([name, type]) => ({ name, type }));
  const nav = (name: string, toType: string) => ({ name, toType, collection: false });
  const f = fake1C({
    store,
    writable: true,
    honorSelect: true,
    entities: {
      [es]: {
        entitySet: es,
        class: "document",
        properties: properties({
          Ref_Key: "Edm.Guid",
          Date: "Edm.DateTime",
          DataVersion: "Edm.Binary",
          Number: "Edm.String",
          Posted: "Edm.Boolean",
          DeletionMark: "Edm.Boolean",
          Организация_Key: "Edm.Guid",
          ПериодРегистрации: "Edm.DateTime",
          Комментарий: "Edm.String",
          ...(target ? { Контрагент_Key: "Edm.Guid" } : { ВидОперации: "Edm.String" }),
          [table]: "Collection(StandardODATA." + rowSet + "_RowType)",
        }),
        navigations: [
          nav("Организация", "Catalog_Организации"),
          ...(target ? [nav("Контрагент", parties)] : []),
        ],
      },
      [rowSet]: {
        entitySet: rowSet,
        class: "other",
        properties: properties({
          Ref_Key: "Edm.Guid",
          LineNumber: "Edm.Int64",
          МесяцНалоговогоПериода: "Edm.DateTime",
          ...(target
            ? { [key]: "Edm.Guid", Налог: "Edm.Decimal" }
            : { [field]: "Edm.String", [type]: "Edm.String", СуммаДохода: "Edm.Decimal" }),
        }),
        navigations: target ? [nav(field, target)] : [],
      },
    },
  });
  const context = {
    conn: f.conn,
    channel: "http" as const,
    confirm: { configured: true, authorized: true },
    operations: new MemoryOperationStore(),
  };
  const request = async (method: string, url: string, body?: Row) => {
    const r = await dispatch(context, { method, path: url, ...(body ? { body } : {}) });
    return { status: r.status, body: r.body as Row };
  };
  const attrs = {
    Организация_Key: ORG,
    ПериодРегистрации: period,
    ...(target ? { Контрагент_Key: cp } : { ВидОперации: "ДоходыКонтрагентов" }),
  };
  const row = (value: string, as = persons): Row => ({
    МесяцНалоговогоПериода: period,
    ...(target
      ? { [key]: value, Налог: 1.79 }
      : { [field]: value, [type]: "StandardODATA." + as, СуммаДохода: 83.44 }),
  });
  const post = (...rows: Row[]) =>
    request("POST", path, { date, attributes: attrs, tables: { [table]: rows } });
  const prepare = (value: string) =>
    request("POST", "/v1/prepare", {
      target: resource,
      organization: ORG,
      date,
      draft: { fields: attrs, tables: { [table]: [row(value)] } },
    });
  const confirm = (operation: unknown) => request("POST", "/v1/operations/" + String(operation) + "/confirm");
  const seed = (...rows: Row[]) =>
    store[es]!.push({
      ...attrs,
      Number: "117",
      Date: date + "T00:00:00",
      Ref_Key: ref,
      Posted: false,
      DeletionMark: false,
      [table]: rows.map((r, i) => ({ ...r, LineNumber: String(i + 1) })),
    });
  return { row, store, f, post, prepare, confirm, seed, request, table, url: path + "/" + ref };
}
describe.each([
  [parties, cp, person],
  [persons, person, cp],
  [null, person, cp],
] as const)("row target %s", (target, valid, wrong) => {
  it("requires the same concrete target in prepare, preview and confirmation", async () => {
    const { row, prepare, post, confirm, f, table } = fixture(target);
    expect((await prepare(valid)).body.ready).toBe(true);
    expect((await prepare(wrong)).body.ready).toBe(false);
    const invalid = await post(row(valid), row(wrong));
    expect(invalid.status).toBe(422);
    expect(invalid.body).toMatchObject({
      code: "invalid_reference",
      expectedEntitySet: target ?? persons,
      field: table + "[1]." + (target ? key : field),
    });
    expect(invalid.body.detail).toContain("строка 2");
    expect(JSON.stringify(invalid.body)).not.toContain(wrong);
    expect(invalid.body.operationId).toBeUndefined();
    const preview = await post(row(valid));
    expect(preview.status, JSON.stringify(preview.body)).toBe(202);
    expect(f.posts).toHaveLength(0);
    const done = await confirm(preview.body.operationId);
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(f.posts).toHaveLength(1);
    expect(f.posts[0]?.body[table]).toMatchObject([row(valid)]);
    expect(f.actions).toHaveLength(0);
  });
  it("rechecks a disappearance before the first mutation", async () => {
    const { row, post, confirm, store, f } = fixture(target);
    const p = await post(row(valid));
    expect(p.status).toBe(202);
    store[target ?? persons] = [];
    const result = await confirm(p.body.operationId);
    expect(result.body.code).toBe("invalid_reference");
    expect(f.posts).toHaveLength(0);
    expect(f.patches).toHaveLength(0);
    expect(f.actions).toHaveLength(0);
  });
  it("does not reinterpret inherited rows when only a comment changes", async () => {
    const { row, seed, request, confirm, f, url } = fixture(target);
    seed(row(wrong));
    const p = await request("PATCH", url, { comment: "Правка заголовка" });
    expect(p.status, JSON.stringify(p.body)).toBe(202);
    const done = await confirm(p.body.operationId);
    expect(done.status).toBe(200);
    expect(f.patches[0]?.body).toEqual({ Комментарий: "Правка заголовка" });
    expect(f.actions).toHaveLength(0);
  });
  it("checks only new catalog links in a whole-section PATCH", async () => {
    const { row, seed, request, confirm, f, url, table } = fixture(target);
    seed(row(wrong), row(valid));
    const bad = await request("PATCH", url, { tables: { [table]: [row(wrong), row(wrong)] } });
    expect(bad.status, JSON.stringify(bad.body)).toBe(422);
    expect(f.patches).toHaveLength(0);
    const p = await request("PATCH", url, {
      tables: { [table]: [row(wrong), { ...row(valid), [target ? "Налог" : "СуммаДохода"]: 59.18 }] },
    });
    expect(p.status, JSON.stringify(p.body)).toBe(202);
    expect((await confirm(p.body.operationId)).status).toBe(200);
    expect(f.patches).toHaveLength(1);
    expect(f.actions).toHaveLength(0);
  });
});
it("the other composite branch carries its explicit type even when the type arrives first", async () => {
  const { row, post, table } = fixture(null);
  const ordered = row(cp, parties);
  const typeFirst = { [type]: ordered[type], ...ordered };
  const result = await post(typeFirst);
  expect(result.status, JSON.stringify(result.body)).toBe(202);
  expect((result.body.payload as Row)[table]).toMatchObject([ordered]);
});
it("partial line edit replaces one reference only and preserves unrelated historical rows", async () => {
  const { row, seed, request, confirm, f, url, table } = fixture(parties);
  seed(row(person), row(cp));
  const line = url + "/lines/" + table + "/2";
  const bad = await request("PATCH", line, { [key]: person });
  expect(bad.status, JSON.stringify(bad.body)).toBe(422);
  const p = await request("PATCH", line, { Налог: 2.24 });
  expect(p.status, JSON.stringify(p.body)).toBe(202);
  expect((await confirm(p.body.operationId)).status).toBe(200);
  expect(f.patches[0]?.body[table]).toMatchObject([{ [key]: person }, { [key]: cp, Налог: 2.24 }]);
});

it("refuses a client-specified catalog in place of a published navigation", async () => {
  const { post, row, f } = fixture(parties);
  const bad = await post({ ...row(cp), [key]: { guid: person, type: persons } });
  expect(bad.status, JSON.stringify(bad.body)).toBe(422);
  expect(bad.body).toMatchObject({ code: "invalid_reference_type", expectedEntitySet: parties });
  expect(f.posts).toHaveLength(0);
});

it("supports the namespace-qualified catalog name and validates repeated cells by target", async () => {
  const { post, row, f } = fixture("StandardODATA." + parties);
  const bad = await post(row(person));
  expect(bad.status).toBe(422);
  const before = f.gets.length;
  const valid = await post(...Array.from({ length: 12 }, () => row(cp)));
  expect(valid.status, JSON.stringify(valid.body)).toBe(202);
  const reads = f.gets.slice(before).filter((path) => path.startsWith(parties + "?"));
  expect(reads.length).toBeLessThan(5);
  expect(f.posts).toHaveLength(0);
});

it("rejects a failed lookup without presenting it as a deleted object", async () => {
  const { post, f, row } = fixture(persons);
  f.failGetOn((path) => (path.startsWith(persons) ? new Error("synthetic failure") : undefined));
  const result = await post(row(person));
  expect(result.status, JSON.stringify(result.body)).toBe(422);
  expect(result.body.detail).toContain("Не удалось подтвердить");
  expect(result.body.detail).not.toMatch(/удален|удалён|synthetic failure/);
  expect(f.posts).toHaveLength(0);
});

it("does not accept the live header entry as proof of a deleted row entry in another catalog", async () => {
  const { post, row, f, store } = fixture(persons);
  store[persons]!.push({ ...active(cp), DeletionMark: true });
  const result = await post(row(cp));
  expect(result.status, JSON.stringify(result.body)).toBe(422);
  expect(result.body).toMatchObject({ code: "invalid_reference", expectedEntitySet: persons });
  expect(f.posts).toHaveLength(0);
});

it("accepts an empty optional key and rejects conflicting explicit composite types", async () => {
  const regular = fixture(parties);
  const blank = await regular.post(regular.row("00000000-0000-0000-0000-000000000000"));
  expect(blank.status, JSON.stringify(blank.body)).toBe(202);
  const composite = fixture(null);
  const conflict = await composite.post({ ...composite.row(person), [field]: { guid: cp, type: parties } });
  expect(conflict.status, JSON.stringify(conflict.body)).toBe(422);
  expect(conflict.body.code).toBe("invalid_reference_type");
});
