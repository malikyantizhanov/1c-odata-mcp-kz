import { describe, expect, it } from "vitest";
import { baseStore, fake1C, id, ORG, type Row } from "./support/fake-1c.js";
import { MemoryOperationStore } from "../src/core/operation-store.js";
import { prepareCreate } from "../src/core/engine.js";
import { prepareRest } from "../src/core/prepare/rest.js";
import { dispatch } from "../src/rest/router.js";
import { toolWriteCaller } from "../src/rest/tool-caller.js";
import { POA_DOCUMENT as POA } from "../src/tools/poa-supplier.js";
import { prepareDocument, prepareDocumentPatch } from "../src/tools/write-documents.js";

const PARTY = id(510),
  PERSON = id(512),
  OTHER_ORG = id(520);
const props = (type: string, ...names: string[]) => names.map((name) => ({ name, type }));
const data = {
  organization: ORG,
  date: "2026-12-24",
  personRef: PERSON,
  counterpartyRef: PARTY,
  receiveFrom: "Склад",
  lines: [{ name: "Редуктор", quantity: 3 }],
};
/** Доверенности организации, новые первыми: [дата, действует до, прочее]. */
const past = (...rows: Array<[string, string, Row?]>): Row[] =>
  rows.map(([from, until, extra], i) => ({
    Ref_Key: id(600 + i),
    Number: String(90 - i),
    Date: from + "T10:00:00",
    ДатаДействия: until + "T00:00:00",
    Организация_Key: ORG,
    ФизЛицо_Key: id(530 + i),
    Контрагент_Key: id(540 + i),
    Posted: false,
    DeletionMark: false,
    ...extra,
  }));
const TEN = past(["2026-12-20", "2026-12-30"], ["2026-11-25", "2026-12-05"], ["2026-10-01", "2026-10-11"]);

function setup(history: Row[]) {
  const store = baseStore();
  store.Catalog_Контрагенты = [
    {
      Ref_Key: PARTY,
      Description: "Север",
      НаименованиеПолное: "Север",
      DeletionMark: false,
      IsFolder: false,
    },
  ];
  store.Catalog_ФизическиеЛица = [
    { Ref_Key: PERSON, Description: "Пример Получатель", DeletionMark: false, IsFolder: false },
  ];
  store[POA] = history;
  const f = fake1C({
    store,
    writable: true,
    honorSelect: true,
    entities: {
      [POA]: {
        properties: [
          ...props("Edm.Guid", "Ref_Key", "Организация_Key", "ФизЛицо_Key", "Контрагент_Key"),
          ...props("Edm.Boolean", "Posted", "DeletionMark"),
          ...props("Edm.String", "Number", "НаПолучениеОт", "ПоДокументу", "Комментарий", "DataVersion"),
          ...props("Edm.DateTime", "Date", "ДатаДействия"),
          { name: "Товары", type: "Collection(StandardODATA." + POA + "_Товары_RowType)" },
        ],
        navigations: [
          { name: "Контрагент", toType: "Catalog_Контрагенты", collection: false },
          { name: "ФизЛицо", toType: "Catalog_ФизическиеЛица", collection: false },
        ],
      },
      [POA + "_Товары"]: {
        navigations: [],
        properties: [
          ...props("Edm.Int64", "LineNumber"),
          ...props("Edm.String", "НаименованиеТовара", "НаименованиеТовара_Type"),
          ...props("Edm.Decimal", "Количество"),
          ...props("Edm.Guid", "ЕдиницаПоКлассификатору_Key"),
        ],
      },
    },
  });
  const ctx = {
    conn: f.conn,
    channel: "http" as const,
    confirm: { configured: true, authorized: true },
    operations: new MemoryOperationStore(),
    callWriteTool: toolWriteCaller(f.conn),
  };
  const post = async (path: string, body?: unknown) => {
    const result = await dispatch(ctx, { method: "POST", path, body });
    return { status: result.status, body: result.body as Row };
  };
  return { ...f, post };
}
const tables = {
  Товары: [{ НаименованиеТовара: "Редуктор", НаименованиеТовара_Type: "Edm.String", Количество: 3 }],
};
const header = { ФизЛицо_Key: PERSON, Контрагент_Key: PARTY, НаПолучениеОт: "Склад" };

describe("Срок действия доверенности не назван", () => {
  it("берётся принятый в организации — в предпросмотре, карточке и записи одинаково", async () => {
    const f = setup([...TEN]);
    const pre = await f.post("/v1/workflows/power-of-attorney", data);
    expect(pre.status, JSON.stringify(pre.body)).toBe(202);
    expect(JSON.stringify(pre.body)).toContain("Срок действия — 10 дней, до 03.01.2027");
    expect(f.posts).toHaveLength(0);
    const confirm = await f.post("/v1/operations/" + pre.body.operationId + "/confirm");
    expect(confirm.status, JSON.stringify(confirm.body)).toBeLessThan(300);
    expect(f.store[POA]!.at(-1)).toMatchObject({ ДатаДействия: "2027-01-03T00:00:00", Posted: false });
  });

  it("общее создание документа и POST раздела дают тот же срок", async () => {
    const f = setup([...TEN]);
    const common = { entitySet: POA, date: data.date, organization: ORG };
    const standard = await prepareDocument(f.conn, { ...common, fields: header, tables });
    const core = await prepareCreate({ conn: f.conn }, "powers-of-attorney", {
      date: data.date,
      organization: ORG,
      attributes: header,
      tables,
    });
    expect(standard.payload.ДатаДействия).toBe("2027-01-03T00:00:00");
    expect(core.payload).toMatchObject({ ДатаДействия: "2027-01-03T00:00:00" });
  });

  it("подготовка показывает срок и его источник, аргументы записи не меняет", async () => {
    const f = setup([...TEN]);
    const out = await prepareRest(f.conn, {
      target: "power-of-attorney",
      organization: ORG,
      date: data.date,
      draft: data,
    });
    expect(out.ready, JSON.stringify(out.questions)).toBe(true);
    expect(out.writeWith?.args).not.toHaveProperty("validUntil");
    expect(out.fields).toContainEqual(
      expect.objectContaining({ field: "validUntil", value: "2027-01-03", source: "organization_history" }),
    );
  });

  it("названный срок остаётся как есть, прошлые доверенности не читаются", async () => {
    const f = setup([...TEN]);
    const r = await prepareDocument(f.conn, {
      entitySet: POA,
      date: data.date,
      organization: ORG,
      fields: { ...header, ДатаДействия: "2027-02-01" },
      tables,
    });
    expect(String(r.payload.ДатаДействия)).toContain("2027-02-01");
    expect(r.notes.join(" ")).not.toContain("как в последних доверенностях");
  });

  it.each([
    [
      "сроки разные",
      past(["2026-12-20", "2026-12-30"], ["2026-11-25", "2026-12-25"], ["2026-10-01", "2026-10-11"]),
    ],
    ["прошлых меньше трёх", TEN.slice(0, 2)],
    ["прошлые другой организации", TEN.map((row) => ({ ...row, Организация_Key: OTHER_ORG }))],
    ["прошлые помечены на удаление", TEN.map((row) => ({ ...row, DeletionMark: true }))],
    ["в прошлых срок пустой", TEN.map((row) => ({ ...row, ДатаДействия: "0001-01-01T00:00:00" }))],
  ])("%s — вопрос о сроке, а не выдуманная дата", async (_name, history) => {
    const f = setup(history);
    const pre = await f.post("/v1/workflows/power-of-attorney", data);
    expect(pre.status).toBe(422);
    expect(pre.body).toMatchObject({ code: "missing_fields", field: "validUntil" });
    const out = await prepareRest(f.conn, {
      target: "power-of-attorney",
      organization: ORG,
      date: data.date,
      draft: data,
    });
    expect(out.ready).toBe(false);
    expect(out.questions).toContainEqual(expect.objectContaining({ field: "validUntil" }));
    expect(f.posts).toHaveLength(0);
  });

  it("разные сроки названы в отказе, правка документа срок не трогает", async () => {
    const f = setup(
      past(["2026-12-20", "2026-12-30"], ["2026-11-25", "2026-12-25"], ["2026-10-01", "2026-10-02"]),
    );
    const pre = await f.post("/v1/workflows/power-of-attorney", data);
    expect(JSON.stringify(pre.body)).toContain("№ 90 — 10 дней, № 89 — 30 дней, № 88 — 1 день");
    const change = await prepareDocumentPatch(f.conn, {
      entitySet: POA,
      ref: id(600),
      fields: { ПоДокументу: "Счёт № 85" },
    });
    expect(change.patch).not.toHaveProperty("ДатаДействия");
  });
});
