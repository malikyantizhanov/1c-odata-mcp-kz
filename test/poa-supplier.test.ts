import { describe, expect, it, vi } from "vitest";
import { baseStore, fake1C, id, ORG, type Row } from "./support/fake-1c.js";
import { prepareCreate, prepareUpdate } from "../src/core/engine.js";
import { prepareDocument, prepareDocumentPatch } from "../src/tools/write-documents.js";
import { fillPoaSupplier, POA_DOCUMENT as POA } from "../src/tools/poa-supplier.js";
import { MemoryOperationStore } from "../src/core/operation-store.js";
import { prepareRest } from "../src/core/prepare/rest.js";
import { dispatch } from "../src/rest/router.js";
import { toolWriteCaller } from "../src/rest/tool-caller.js";
import { powerOfAttorneyPrintData } from "../src/tools/print-power-of-attorney.js";

const PARTY = id(510),
  OLD = id(511),
  PERSON = id(512),
  DOC = id(513);
const FULL = "Товарищество с ограниченной ответственностью «Север»";
const OLD_NAME = "Акционерное общество «Прежнее»";
const DAY = "2026-11-18";
const props = (type: string, ...names: string[]) => names.map((name) => ({ name, type }));
const data = {
  organization: ORG,
  date: DAY,
  validUntil: "2026-11-27",
  personRef: PERSON,
  counterpartyRef: PARTY,
  byDocument: "По счёту №17",
  lines: [{ name: "Картон", quantity: 4 }],
};
const generic = {
  date: DAY,
  organization: ORG,
  attributes: {
    Контрагент_Key: PARTY,
    ФизЛицо_Key: PERSON,
    ДатаДействия: "2026-11-27",
    ПоДокументу: data.byDocument,
  },
  tables: {
    Товары: [{ НаименованиеТовара: "Картон", НаименованиеТовара_Type: "Edm.String", Количество: 4 }],
  },
};

function setup(text = OLD_NAME) {
  const store = baseStore();
  store.Catalog_Контрагенты = [
    { Ref_Key: PARTY, Description: "Север", НаименованиеПолное: FULL, DeletionMark: false, IsFolder: false },
    {
      Ref_Key: OLD,
      Description: "Прежнее",
      НаименованиеПолное: OLD_NAME,
      DeletionMark: false,
      IsFolder: false,
    },
  ];
  store.Catalog_ФизическиеЛица = [
    { Ref_Key: PERSON, Description: "Пример Получатель", DeletionMark: false, IsFolder: false },
  ];
  store[POA] = [
    {
      Ref_Key: DOC,
      Number: "17",
      Date: DAY + "T00:00:00",
      Posted: false,
      DeletionMark: false,
      Организация_Key: ORG,
      ФизЛицо_Key: PERSON,
      Контрагент_Key: OLD,
      НаПолучениеОт: text,
      Товары: generic.tables.Товары,
    },
  ];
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
  const operations = new MemoryOperationStore();
  const ctx = {
    conn: f.conn,
    channel: "http" as const,
    confirm: { configured: true, authorized: true },
    operations,
    callWriteTool: toolWriteCaller(f.conn),
  };
  const request = async (method: string, path: string, body?: unknown) => {
    const result = await dispatch(ctx, { method, path, body });
    return { status: result.status, body: result.body as Row };
  };
  return {
    ...f,
    ctx,
    request,
    party: store.Catalog_Контрагенты[0]!,
    previous: store.Catalog_Контрагенты[1]!,
    doc: store[POA][0]!,
  };
}

describe("Полное наименование поставщика в доверенности", () => {
  it("REST workflow and confirmed OData record contain the full name", async () => {
    const f = setup();
    const pre = await f.request("POST", "/v1/workflows/power-of-attorney", data);
    expect(pre.status, JSON.stringify(pre.body)).toBe(202);
    expect(pre.body.card).toMatchObject({
      notes: expect.arrayContaining([expect.stringContaining("полному наименованию поставщика")]),
    });
    expect(JSON.stringify(pre.body)).toContain("НаПолучениеОт");
    expect(f.posts).toHaveLength(0);
    const confirm = await f.request("POST", "/v1/operations/" + pre.body.operationId + "/confirm");
    expect(confirm.status, JSON.stringify(confirm.body)).toBeLessThan(300);
    expect(f.posts).toHaveLength(1);
    expect(f.store[POA]!.at(-1)).toMatchObject({ НаПолучениеОт: FULL, Контрагент_Key: PARTY, Posted: false });
  });
  it("REST collection POST, generic document create and MCP tool all agree", async () => {
    const f = setup();
    const core = await prepareCreate({ conn: f.conn }, "powers-of-attorney", generic);
    const standard = await prepareDocument(f.conn, {
      entitySet: POA,
      date: DAY,
      organization: ORG,
      fields: generic.attributes,
      tables: generic.tables,
    });
    const mcp = await f.call("write.document.create_document", {
      entitySet: POA,
      date: DAY,
      organization: ORG,
      fields: generic.attributes,
      tables: generic.tables,
    });
    expect(mcp.isError, JSON.stringify(mcp.content)).toBeFalsy();
    for (const doc of [core.payload, standard.payload, mcp.structuredContent?.payload]) {
      expect(doc).toMatchObject({ НаПолучениеОт: FULL, Контрагент_Key: PARTY, Posted: false });
      expect(doc).not.toHaveProperty("Должность");
      expect(doc).not.toHaveProperty("Паспорт");
    }
    expect(standard.notes.join(" ")).toContain("полному наименованию поставщика");
    expect(f.posts).toHaveLength(0);
  });
  it("prepare shows a verified source and does not claim it is a manual value", async () => {
    const f = setup();
    const out = await prepareRest(f.conn, {
      target: "power-of-attorney",
      organization: ORG,
      date: DAY,
      draft: data,
    });
    expect(out.ready, JSON.stringify(out.questions)).toBe(true);
    expect(out.writeWith?.args).not.toHaveProperty("receiveFrom");
    expect(out.fields).toContainEqual(
      expect.objectContaining({ field: "receiveFrom", value: FULL, source: "verified_counterparty" }),
    );
  });
  it.each([OLD_NAME, ""])("changing the supplier replaces a matched or blank old default", async (old) => {
    const f = setup(old);
    const change = { Контрагент_Key: PARTY };
    const direct = await prepareDocumentPatch(f.conn, { entitySet: POA, ref: DOC, fields: change });
    expect(direct.patch).toMatchObject({ ...change, НаПолучениеОт: FULL });
    const core = await prepareUpdate(
      { conn: f.conn },
      "powers-of-attorney",
      DOC,
      { attributes: change },
      { mode: "patch" },
    );
    expect(core.payload).toMatchObject({ ...change, НаПолучениеОт: FULL });
    const pre = await f.request("PATCH", "/v1/documents/powers-of-attorney/" + DOC, {
      counterpartyRef: PARTY,
    });
    expect(pre.status, JSON.stringify(pre.body)).toBe(202);
    expect(JSON.stringify(pre.body)).toContain(FULL);
    const confirm = await f.request("POST", "/v1/operations/" + pre.body.operationId + "/confirm");
    expect(confirm.status, JSON.stringify(confirm.body)).toBeLessThan(300);
    expect(f.doc).toMatchObject({ ...change, НаПолучениеОт: FULL, Posted: false });
  });
  it("keeps a previous manual field and warns after changing supplier", async () => {
    const f = setup("Склад № 3");
    const change = await prepareDocumentPatch(f.conn, {
      entitySet: POA,
      ref: DOC,
      fields: { Контрагент_Key: PARTY },
    });
    expect(change.patch).not.toHaveProperty("НаПолучениеОт");
    expect(change.notes.join(" ")).toContain("прежний текст");
  });
  it.each(["Пункт выдачи №4", "", "  Юридическое название №9   "])(
    "explicit input survives creation and change",
    async (manual) => {
      const f = setup();
      const built = await f.call("write.document.create_power_of_attorney", { ...data, receiveFrom: manual });
      expect(built.isError, JSON.stringify(built.content)).toBeFalsy();
      expect(built.structuredContent?.payload).toHaveProperty("НаПолучениеОт", manual);
      const patch = await prepareDocumentPatch(f.conn, {
        entitySet: POA,
        ref: DOC,
        fields: { Контрагент_Key: PARTY, НаПолучениеОт: manual },
      });
      expect(patch.patch.НаПолучениеОт).toBe(manual);
    },
  );
  it("fallback print uses a verified supplier when the saved field is empty", async () => {
    const f = setup("");
    expect((await powerOfAttorneyPrintData(f.conn, DOC)).form.supplier).toBe(OLD_NAME);
    f.previous.DeletionMark = true;
    expect((await powerOfAttorneyPrintData(f.conn, DOC)).form.supplier).toBeUndefined();
    f.doc.НаПолучениеОт = "Вручную";
    expect((await powerOfAttorneyPrintData(f.conn, DOC)).form.supplier).toBe("Вручную");
  });
  it.each(["DeletionMark", "IsFolder"])("rejects inactive suppliers", async (flag) => {
    const f = setup();
    f.party[flag] = true;
    await expect(fillPoaSupplier(f.conn, POA, { Контрагент_Key: PARTY })).rejects.toThrow("действующего");
  });
});

describe("Publication and manual choice boundaries", () => {
  it("REST collection preview and confirmed creation agree with the native header", async () => {
    const f = setup();
    const preview = await f.request("POST", "/v1/documents/powers-of-attorney", generic);
    expect(preview.status, JSON.stringify(preview.body)).toBe(202);
    expect(preview.body.payload).toMatchObject({ НаПолучениеОт: FULL, Контрагент_Key: PARTY, Posted: false });
    expect(JSON.stringify(preview.body)).toContain("полному наименованию поставщика");
    expect(f.posts).toHaveLength(0);
    const confirm = await f.request("POST", "/v1/operations/" + preview.body.operationId + "/confirm");
    expect(confirm.status, JSON.stringify(confirm.body)).toBeLessThan(300);
    expect(f.store[POA]!.at(-1)).toMatchObject({ НаПолучениеОт: FULL, Контрагент_Key: PARTY, Posted: false });
    expect(f.posts).toHaveLength(1);
    expect(f.patches).toHaveLength(0);
  });
  it("does not silently confirm a changed supplier name", async () => {
    const f = setup();
    const preview = await f.request("POST", "/v1/workflows/power-of-attorney", data);
    expect(preview.status).toBe(202);
    f.party.НаименованиеПолное = "Прежнее согласование недействительно";
    const confirm = await f.request("POST", "/v1/operations/" + preview.body.operationId + "/confirm");
    expect(confirm.status, JSON.stringify(confirm.body)).toBe(412);
    expect(f.posts).toHaveLength(0);
  });
  it("does not replace an explicit name in the REST workflow or add it as a default", async () => {
    const f = setup();
    const manual = "Получение со склада «Филиал»";
    const out = await prepareRest(f.conn, {
      target: "power-of-attorney",
      organization: ORG,
      date: DAY,
      draft: { ...data, receiveFrom: manual },
    });
    expect(out.ready, JSON.stringify(out.questions)).toBe(true);
    expect(out.writeWith).toMatchObject({ args: { receiveFrom: manual } });
    expect(out.fields).not.toContainEqual(expect.objectContaining({ source: "verified_counterparty" }));
    const preview = await f.request("POST", "/v1/workflows/power-of-attorney", {
      ...data,
      receiveFrom: manual,
    });
    expect(preview.status, JSON.stringify(preview.body)).toBe(202);
    expect(JSON.stringify(preview.body)).toContain(manual);
    expect(JSON.stringify(preview.body)).not.toContain("заполнено по полному");
  });
  it("generic PATCH preserves current custom text and an explicitly cleared field", async () => {
    const f = setup("Архивный текст");
    const core = await prepareUpdate(
      { conn: f.conn },
      "powers-of-attorney",
      DOC,
      { attributes: { Контрагент_Key: PARTY } },
      { mode: "patch" },
    );
    expect(core.payload).toEqual({ Контрагент_Key: PARTY });
    expect(core.notes.join(" ")).toContain("прежний текст");
    const cleared = await prepareUpdate(
      { conn: f.conn },
      "powers-of-attorney",
      DOC,
      { attributes: { Контрагент_Key: PARTY, НаПолучениеОт: "" } },
      { mode: "patch" },
    );
    expect(cleared.payload).toMatchObject({ НаПолучениеОт: "", Контрагент_Key: PARTY });
  });
  it("a different old manual name is retained even if the old supplier is inactive", async () => {
    const f = setup("Имя из старого договора");
    f.previous.DeletionMark = true;
    const change = { Контрагент_Key: PARTY };
    const notes = await fillPoaSupplier(f.conn, POA, change, f.doc);
    expect(change).not.toHaveProperty("НаПолучениеОт");
    expect(notes.join(" ")).toContain("прежний текст");
  });
  it("absent, wrong and overly short metadata cannot produce a silent, truncated value", async () => {
    const f = setup();
    const em = (await f.conn.getMetadata()).entities.get(POA)!;
    const prop = em.properties.find((p) => p.name === "НаПолучениеОт")!;
    const change = { Контрагент_Key: PARTY };
    prop.maxLength = 7;
    expect((await fillPoaSupplier(f.conn, POA, change)).join(" ")).toContain("не помещается");
    expect(change).not.toHaveProperty("НаПолучениеОт");
    prop.type = "Edm.Int64";
    expect(await fillPoaSupplier(f.conn, POA, change)).toEqual([]);
    em.properties.splice(em.properties.indexOf(prop), 1);
    expect(await fillPoaSupplier(f.conn, POA, change)).toEqual([]);
    expect(change).not.toHaveProperty("НаПолучениеОт");
  });
  it.each(["НаименованиеПолное", "DeletionMark", "IsFolder"])(
    "does not fill when %s is missing",
    async (key) => {
      const f = setup();
      if (key === "НаименованиеПолное") f.party[key] = "  ";
      else delete f.party[key];
      const draft = { Контрагент_Key: PARTY };
      const notes = await fillPoaSupplier(f.conn, POA, draft);
      expect(notes.join(" ")).toContain("вручную");
      expect(draft).not.toHaveProperty("НаПолучениеОт");
    },
  );
  it("does not apply a name returned for a different supplier", async () => {
    const f = setup();
    vi.spyOn(f.conn.client, "getEntity").mockResolvedValueOnce(f.previous);
    const draft = { Контрагент_Key: PARTY };
    expect((await fillPoaSupplier(f.conn, POA, draft)).join(" ")).toContain("вручную");
    expect(draft).not.toHaveProperty("НаПолучениеОт");
  });
  it("refuses to carry an old default onto a supplier with no verified full name", async () => {
    const f = setup();
    f.party.НаименованиеПолное = "";
    await expect(
      prepareDocumentPatch(f.conn, { entitySet: POA, ref: DOC, fields: { Контрагент_Key: PARTY } }),
    ).rejects.toThrow("вручную");
    expect(f.patches).toHaveLength(0);
  });
  it("does not read supplier data for unrelated changes, other documents, zero references or explicit text", async () => {
    const f = setup();
    const count = f.gets.length;
    await fillPoaSupplier(f.conn, "Document_ПоступлениеТоваровУслуг", { Контрагент_Key: PARTY });
    await fillPoaSupplier(f.conn, POA, { Комментарий: "Произвольная правка" }, f.doc);
    await fillPoaSupplier(f.conn, POA, { Контрагент_Key: OLD }, f.doc);
    await fillPoaSupplier(f.conn, POA, { Контрагент_Key: PARTY, НаПолучениеОт: "Задано" });
    await fillPoaSupplier(f.conn, POA, { Контрагент_Key: "00000000-0000-0000-0000-000000000000" });
    expect(f.gets).toHaveLength(count);
  });
});

describe("Preparation sources are scoped to the supplier and the current document", () => {
  it("prepares a supplier change using the previous persisted header", async () => {
    const f = setup();
    const out = await prepareRest(f.conn, {
      target: "powers-of-attorney",
      action: "patch",
      organization: ORG,
      id: DOC,
      draft: { counterpartyRef: PARTY },
    });
    expect(out.ready, JSON.stringify(out.questions)).toBe(true);
    expect(
      out.fields,
      JSON.stringify({ fields: out.fields, notes: out.notes, writer: out.writeWith }),
    ).toContainEqual(
      expect.objectContaining({ field: "receiveFrom", value: FULL, source: "verified_counterparty" }),
    );
  });
  it("leaves a typed override in a supplier change untouched", async () => {
    const f = setup();
    const pre = await f.request("PATCH", "/v1/documents/powers-of-attorney/" + DOC, {
      counterpartyRef: PARTY,
      receiveFrom: "Из филиала №6",
    });
    expect(pre.status, JSON.stringify(pre.body)).toBe(202);
    const confirm = await f.request("POST", "/v1/operations/" + pre.body.operationId + "/confirm");
    expect(confirm.status, JSON.stringify(confirm.body)).toBeLessThan(300);
    expect(f.doc.НаПолучениеОт).toBe("Из филиала №6");
    expect(f.doc.Контрагент_Key).toBe(PARTY);
  });
  it("does not replace a hand-entered OData header value with another supplier field", async () => {
    const f = setup();
    const created = await f.call("write.document.create_power_of_attorney", {
      ...data,
      fields: { НаПолучениеОт: "Выдача по договору №417" },
    });
    expect(created.isError, JSON.stringify(created.content)).toBeFalsy();
    expect(created.structuredContent?.payload).toMatchObject({ НаПолучениеОт: "Выдача по договору №417" });
  });
  it("does not infer a name from an inaccessible catalog", async () => {
    const f = setup();
    vi.spyOn(f.conn.client, "getEntity").mockRejectedValueOnce(new Error("Read unavailable"));
    const draft = { Контрагент_Key: PARTY };
    expect((await fillPoaSupplier(f.conn, POA, draft)).join(" ")).toContain("вручную");
    expect(draft).not.toHaveProperty("НаПолучениеОт");
    expect(f.posts).toHaveLength(0);
  });
});

describe("Manual text survives preparation", () => {
  it.each(["", "   ", "  От склада № 7  "])(
    "keeps an explicit value without materializing a computed default: '%s'",
    async (value) => {
      const f = setup();
      const prepared = await prepareRest(f.conn, {
        target: "power-of-attorney",
        organization: ORG,
        date: DAY,
        draft: { ...data, receiveFrom: value },
      });
      expect(prepared.ready).toBe(true);
      expect(prepared.fields).not.toContainEqual(
        expect.objectContaining({ source: "verified_counterparty" }),
      );
      expect(prepared.writeWith).toMatchObject({ args: { receiveFrom: value } });
    },
  );
});
