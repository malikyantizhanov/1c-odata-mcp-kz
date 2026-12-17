import { describe, expect, it } from "vitest";
import { fieldValuesOf, tableColumns } from "../src/core/field-values.js";
import { workflowBodySchema, workflowBodyWithValues, workflowOf } from "../src/core/workflows.js";
import { dispatch } from "../src/rest/router.js";
import type { EntityMeta } from "../src/types/odata.js";
import { fake1C, ORG } from "./support/fake-1c.js";

/**
 * Допустимые значения полей в схеме REST (акт сверки — первый документ, переведённый с MCP-инструментов на REST):
 * реквизит-ссылка — ресурс API и путь поиска вариантов, перечисление — значения, составное поле — поле типа;
 * колонки табличных частей; x-values полей тела сценария /v1/workflows/reconciliation и организации базы.
 */

const ACT = "Document_АктСверкиВзаиморасчетов";
type Props = Record<string, Record<string, Record<string, unknown>>>;
const meta = (
  entitySet: string,
  props: Array<[string, string]>,
  navs: Array<[string, string]> = [],
): EntityMeta => ({
  entitySet,
  entityType: entitySet,
  class: "Document",
  shortName: entitySet,
  keys: ["Ref_Key"],
  properties: props.map(([name, type]) => ({ name, type, nullable: true })),
  navigations: navs.map(([name, toType]) => ({ name, toType, collection: false })),
});

describe("допустимые значения реквизитов (field-values)", () => {
  const head = meta(
    ACT,
    [
      ["Ref_Key", "Edm.Guid"],
      ["Ответственный_Key", "Edm.Guid"],
      ["ПредставительКонтрагента_Key", "Edm.Guid"],
      ["Неизвестный_Key", "Edm.Guid"],
      ["СверкаСогласована", "Edm.Boolean"],
      ["ВидОперации", "StandardODATA.ВидыОпераций"],
    ],
    [
      ["Ответственный", "Catalog_Пользователи"],
      ["ПредставительКонтрагента", "Catalog_КонтактныеЛица"],
      ["Неизвестный", "Catalog_НетТакогоВРеестре"],
    ],
  );
  const enums = new Map([["ВидыОпераций", ["Первая", "Вторая"]]]);
  const prop = (name: string) => head.properties.find((p) => p.name === name)!;

  it("ссылка на справочник реестра — ресурс API, где искать варианты и что передавать", () => {
    expect(fieldValuesOf(prop("Ответственный_Key"), head, enums)).toMatchObject({
      ref: "catalogs/users",
      valuesFrom: "GET /v1/catalogs/users?q=<название или код>",
    });
    expect(fieldValuesOf(prop("ПредставительКонтрагента_Key"), head, enums).ref).toBe(
      "catalogs/contact-persons",
    );
  });

  it("ссылка вне реестра — EntitySet 1С; перечисление — allowedValues; простой тип — без значений", () => {
    expect(fieldValuesOf(prop("Неизвестный_Key"), head, enums)).toMatchObject({
      refOnec: "Catalog_НетТакогоВРеестре",
    });
    expect(fieldValuesOf(prop("ВидОперации"), head, enums)).toEqual({
      enum: "ВидыОпераций",
      allowedValues: ["Первая", "Вторая"],
    });
    expect(fieldValuesOf(prop("СверкаСогласована"), head, enums)).toEqual({});
  });

  it("колонки табличной части: ссылка на договор, составной «Документ», LineNumber только чтение", () => {
    const row = meta(
      `${ACT}_ПоДаннымОрганизации`,
      [
        ["Ref_Key", "Edm.Guid"],
        ["LineNumber", "Edm.Int64"],
        ["Документ", "Edm.String"],
        ["Документ_Type", "Edm.String"],
        ["Дебет", "Edm.Double"],
        ["Договор_Key", "Edm.Guid"],
      ],
      [["Договор", "Catalog_ДоговорыКонтрагентов"]],
    );
    const cols = tableColumns(new Map([[row.entitySet, row]]), ACT, "ПоДаннымОрганизации", enums)!;
    expect(cols.map((c) => c.name)).toEqual(["LineNumber", "Документ", "Дебет", "Договор_Key"]);
    expect(cols[0]).toMatchObject({ writable: false });
    expect(cols[1]).toMatchObject({ composite: { typeField: "Документ_Type" } });
    expect(cols[3]).toMatchObject({ ref: "catalogs/contracts" });
    expect(tableColumns(new Map(), ACT, "Нет", enums)).toBeUndefined();
  });
});

describe("сценарий /v1/workflows/reconciliation: x-values полей тела", () => {
  const def = workflowOf("reconciliation")!;

  it("контрагент, договор (после контрагента и организации), организация и период — с подсказками", () => {
    const props = workflowBodySchema(def).properties as Record<
      string,
      Record<string, Record<string, unknown>>
    >;
    expect(props.counterparty!["x-values"]).toMatchObject({
      ref: "catalogs/counterparties",
      lookup: { method: "GET", path: "/v1/catalogs/counterparties" },
    });
    expect(props.contract!["x-values"]).toMatchObject({
      ref: "catalogs/contracts",
      dependsOn: ["counterparty", "organization"],
      lookup: { query: { owner: "{counterparty}", organization: "{organization}" } },
    });
    expect(props.organization!["x-values"]).toMatchObject({ ref: "catalogs/organizations" });
    expect(props.organization!["x-values"].liveOrganizations).toBeUndefined();
    expect(props.to!["x-values"].default).toMatch(/Алмат/);
  });

  it("с подключением — организации базы списком (allowedValues и options с id)", async () => {
    const f = fake1C();
    const props = (await workflowBodyWithValues(def, f.conn)).properties as Props;
    expect(props.organization!["x-values"].allowedValues).toEqual(["Aru Market ИП"]);
    expect(props.organization!["x-values"].options).toEqual([
      expect.objectContaining({ id: ORG, name: "Aru Market ИП" }),
    ]);
    // Без подключения — та же схема без списка.
    const bare = (await workflowBodyWithValues(def, undefined)).properties as Props;
    expect(bare.organization!["x-values"].allowedValues).toBeUndefined();
  });

  it("GET /v1/schema/reconciliation отдаёт x-values в теле", async () => {
    const res = await dispatch({ channel: "http" }, { method: "GET", path: "/v1/schema/reconciliation" });
    expect(res.status).toBe(200);
    const body = res.body as { body: { properties: Record<string, Record<string, unknown>> } };
    expect(body.body.properties.counterparty!["x-values"]).toBeDefined();
  });
});

describe("сценарий /v1/workflows/payroll: x-values полей тела", () => {
  const def = workflowOf("payroll")!;

  it("месяц, сотрудники (после организации и месяца), вид начисления, подразделение, способ отражения", () => {
    const props = workflowBodySchema(def).properties as Props;
    expect(Object.keys(props)).toEqual(
      expect.arrayContaining([
        "organization",
        "period",
        "employees",
        "accrualKind",
        "department",
        "reflection",
      ]),
    );
    expect(props.period!["x-values"]).toMatchObject({ accepts: expect.stringMatching(/YYYY-MM/) });
    expect(props.employees!["x-values"]).toMatchObject({
      ref: "payroll/employees",
      dependsOn: ["organization", "period"],
      lookup: { method: "GET", path: "/v1/payroll/employees", query: { organization: "{organization}" } },
    });
    expect(props.accrualKind!["x-values"]).toMatchObject({
      ref: "payroll/accrual-types",
      lookup: { path: "/v1/payroll/accrual-types" },
    });
    expect(props.department!["x-values"]).toMatchObject({
      ref: "catalogs/departments",
      dependsOn: ["organization"],
      lookup: { query: { owner: "{organization}" } },
    });
    expect(props.reflection!["x-values"]).toMatchObject({
      ref: "payroll/reflection-methods",
      lookup: { path: "/v1/payroll/reflection-methods" },
    });
    expect(props.allowDuplicate!["x-values"]!.default).toMatch(/needs_input/);
    expect(props.organization!["x-values"]!.liveOrganizations).toBeUndefined();
    for (const k of ["confirm", "operationId", "database"]) expect(props[k]).toBeUndefined();
  });

  it("ресурсы lookup есть в реестре (сотрудники, виды начислений, подразделения, способы отражения)", async () => {
    for (const name of [
      "payroll/employees",
      "payroll/accrual-types",
      "catalogs/departments",
      "payroll/reflection-methods",
    ]) {
      const res = await dispatch({ channel: "http" }, { method: "GET", path: `/v1/schema/${name}` });
      expect(res.status, name).toBe(200);
    }
  });

  it("GET /v1/schema/payroll с подключением: x-values и организации базы; результат — начисления без печати", async () => {
    const f = fake1C();
    const res = await dispatch(
      { conn: f.conn, channel: "http" },
      { method: "GET", path: "/v1/schema/payroll" },
    );
    expect(res.status).toBe(200);
    const body = res.body as { tool: string; result: Record<string, unknown>; body: { properties: Props } };
    expect(body.tool).toBe("write.payroll.create_payroll_accrual");
    expect(body.result).toMatchObject({ resource: "accruals", printForms: [] });
    expect(body.body.properties.employees!["x-values"]).toBeDefined();
    expect(body.body.properties.organization!["x-values"]!.allowedValues).toEqual(["Aru Market ИП"]);
  });
});

describe("сценарий /v1/workflows/supplier-invoice: x-values полей тела (и полей строк)", () => {
  const def = workflowOf("supplier-invoice")!;

  it("поставщик — поиск, договор — после поставщика и организации, номенклатура, ставки, валюта, счета, склады", () => {
    const props = workflowBodySchema(def).properties as Props;
    expect(props.supplier!["x-values"]).toMatchObject({
      ref: "catalogs/counterparties",
      lookup: { method: "GET", path: "/v1/catalogs/counterparties", query: { q: expect.any(String) } },
    });
    expect(props.contract!["x-values"]).toMatchObject({
      ref: "catalogs/contracts",
      dependsOn: ["supplier", "organization"],
      lookup: { query: { owner: "{supplier}", organization: "{organization}", kind: "СПоставщиком" } },
    });
    expect(props.currency!["x-values"]).toMatchObject({ ref: "catalogs/currencies" });
    expect(props.bankAccount!["x-values"]).toMatchObject({
      ref: "catalogs/bank-accounts",
      dependsOn: ["organization"],
      lookup: { query: { owner: "{organization}" } },
    });
    expect(props.warehouse!["x-values"]).toMatchObject({ ref: "catalogs/warehouses" });
    expect(props.organization!["x-values"]).toMatchObject({ ref: "catalogs/organizations" });
    expect(props.allowDuplicate!["x-values"]!.default).toMatch(/needs_input/);
    const line = (props.lines as unknown as { items: { properties: Props } }).items.properties;
    expect(line.nomenclature!["x-values"]).toMatchObject({
      ref: "catalogs/items",
      lookup: { path: "/v1/catalogs/items" },
    });
    expect(line.vatRate!["x-values"]).toMatchObject({ ref: "catalogs/vat-rates" });
    expect(line.unit!["x-values"]).toMatchObject({ ref: "catalogs/units" });
    for (const k of ["confirm", "operationId", "database"]) expect(props[k]).toBeUndefined();
    expect(String(workflowBodySchema(def).description)).toMatch(/Синонимы полей/);
  });

  it("ресурсы lookup есть в реестре", async () => {
    for (const name of [
      "catalogs/counterparties",
      "catalogs/contracts",
      "catalogs/items",
      "catalogs/vat-rates",
      "catalogs/currencies",
      "catalogs/bank-accounts",
      "catalogs/warehouses",
      "catalogs/units",
    ]) {
      const res = await dispatch({ channel: "http" }, { method: "GET", path: `/v1/schema/${name}` });
      expect(res.status, name).toBe(200);
    }
  });

  it("GET /v1/schema/supplier-invoice с подключением: организации базы; результат — счета поставщика без печати", async () => {
    const f = fake1C();
    const res = await dispatch(
      { conn: f.conn, channel: "http" },
      { method: "GET", path: "/v1/schema/supplier-invoice" },
    );
    expect(res.status).toBe(200);
    const body = res.body as { tool: string; result: Record<string, unknown>; body: { properties: Props } };
    expect(body.tool).toBe("write.purchase.create_supplier_invoice");
    expect(body.result).toMatchObject({ resource: "supplier-invoices", printForms: [] });
    expect(body.body.properties.organization!["x-values"]!.allowedValues).toEqual(["Aru Market ИП"]);
  });
});
