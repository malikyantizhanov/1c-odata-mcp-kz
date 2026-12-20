import { expect, it, describe } from "vitest";
import { dispatch } from "../src/rest/router.js";
import { connectionToolCaller, toolWriteCaller } from "../src/rest/tool-caller.js";
import { fake1C, baseStore, id, ORG, type Store } from "./support/fake-1c.js";
import { MemoryOperationStore } from "../src/core/operation-store.js";
import { projectHrDraft, type HrPublished } from "../src/core/prepare/hr-projection.js";

/**
 * Командировки (Document_КомандировкиОрганизаций): синтетика, без сети.
 * Семантика: СтранаНазначения — место (город/страна) текстом; ОрганизацияНазначения —
 * только принимающая организация; пара сотрудник/физлицо — только строгое совпадение.
 */

const TRIP = "Document_КомандировкиОрганизаций";
const EMP_SET = "Catalog_СотрудникиОрганизаций";
const FIZ_SET = "Catalog_ФизическиеЛица";
const ORG2 = id(21);
const EMP = id(31);
const EMP_DEL = id(32);
const EMP_OTHER = id(33);
const FIZ = id(34);
const FIZ_OTHER = id(35);

function store(): Store {
  const s = baseStore();
  s.Catalog_Организации!.push({
    Ref_Key: ORG2,
    Description: "Филиал",
    DeletionMark: false,
  });
  s[FIZ_SET] = [
    { Ref_Key: FIZ, Description: "Сотрудник Тестовый", DeletionMark: false },
    { Ref_Key: FIZ_OTHER, Description: "Чужой Человек", DeletionMark: false },
  ];
  s[EMP_SET] = [
    {
      Ref_Key: EMP,
      Description: "Сотрудник Тестовый",
      Организация_Key: ORG,
      Физлицо_Key: FIZ,
      DeletionMark: false,
      IsFolder: false,
    },
    {
      Ref_Key: EMP_DEL,
      Description: "Удалённый Работник",
      Организация_Key: ORG,
      Физлицо_Key: FIZ,
      DeletionMark: true,
      IsFolder: false,
    },
    {
      Ref_Key: EMP_OTHER,
      Description: "Чужой Человек",
      Организация_Key: ORG2,
      Физлицо_Key: FIZ_OTHER,
      DeletionMark: false,
      IsFolder: false,
    },
  ];
  s[TRIP] = [];
  return s;
}

const tripMeta = {
  [TRIP]: {
    properties: [
      { name: "Ref_Key", type: "Edm.Guid" },
      { name: "Date", type: "Edm.DateTime" },
      { name: "Number", type: "Edm.String" },
      { name: "Posted", type: "Edm.Boolean" },
      { name: "DeletionMark", type: "Edm.Boolean" },
      { name: "Организация_Key", type: "Edm.Guid" },
      { name: "СтранаНазначения", type: "Edm.String" },
      { name: "ОрганизацияНазначения", type: "Edm.String" },
      {
        name: "РаботникиОрганизации",
        type: "Collection(StandardODATA.Document_КомандировкиОрганизаций_РаботникиОрганизации_RowType)",
      },
    ],
    navigations: [{ name: "Организация", toType: "Catalog_Организации", collection: false }],
  },
  [`${TRIP}_${"РаботникиОрганизации"}`]: {
    properties: [
      { name: "Сотрудник_Key", type: "Edm.Guid" },
      { name: "ФизЛицо_Key", type: "Edm.Guid" },
      { name: "ДатаНачала", type: "Edm.DateTime" },
      { name: "ДатаОкончания", type: "Edm.DateTime" },
      { name: "Цель", type: "Edm.String" },
    ],
    navigations: [
      { name: "Сотрудник", toType: EMP_SET, collection: false },
      { name: "ФизЛицо", toType: FIZ_SET, collection: false },
    ],
  },
  [`${TRIP}_${"РаботникиОрганизации"}_RowType`]: {
    properties: [
      { name: "Сотрудник_Key", type: "Edm.Guid" },
      { name: "ФизЛицо_Key", type: "Edm.Guid" },
      { name: "ДатаНачала", type: "Edm.DateTime" },
      { name: "ДатаОкончания", type: "Edm.DateTime" },
      { name: "Цель", type: "Edm.String" },
    ],
    navigations: [
      { name: "Сотрудник", toType: EMP_SET, collection: false },
      { name: "ФизЛицо", toType: FIZ_SET, collection: false },
    ],
  },
  [EMP_SET]: {
    properties: [
      { name: "Ref_Key", type: "Edm.Guid" },
      { name: "Description", type: "Edm.String" },
      { name: "Организация_Key", type: "Edm.Guid" },
      { name: "Физлицо_Key", type: "Edm.Guid" },
      { name: "DeletionMark", type: "Edm.Boolean" },
      { name: "IsFolder", type: "Edm.Boolean" },
    ],
    navigations: [],
  },
  [FIZ_SET]: {
    properties: [
      { name: "Ref_Key", type: "Edm.Guid" },
      { name: "Description", type: "Edm.String" },
      { name: "DeletionMark", type: "Edm.Boolean" },
    ],
    navigations: [],
  },
};

function fixture() {
  const f = fake1C({ store: store(), entities: tripMeta });
  const ctx = {
    channel: "http" as const,
    conn: f.conn,
    callTool: connectionToolCaller(f.conn),
    callWriteTool: toolWriteCaller(f.conn),
    operations: new MemoryOperationStore(),
  };
  const prepare = async (body: unknown) => {
    const res = await dispatch(ctx, {
      method: "POST",
      path: "/v1/prepare",
      body,
    });
    return { status: res.status, body: res.body as Record<string, unknown> };
  };
  return { f, prepare };
}

const pub = (): HrPublished => ({
  header: new Set(["Организация_Key", "СтранаНазначения", "ОрганизацияНазначения"]),
  tables: new Map([
    [
      "РаботникиОрганизации",
      new Set(["Сотрудник_Key", "ФизЛицо_Key", "ДатаНачала", "ДатаОкончания", "Цель"]),
    ],
  ]),
});

describe("projectHrDraft: точная проекция", () => {
  it("естественные имена → канонические реквизиты, место — в СтрануНазначения", () => {
    const { draft, issues } = projectHrDraft(
      {
        employee: "Сотрудник Тестовый",
        startDate: "2026-09-10",
        endDate: "2026-09-12",
        destination: "Алматы",
      },
      pub(),
      TRIP,
    );
    expect(issues).toEqual([]);
    expect(draft).toMatchObject({
      СтранаНазначения: "Алматы",
      РаботникиОрганизации: [
        {
          Сотрудник_Key: "Сотрудник Тестовый",
          ДатаНачала: "2026-09-10",
          ДатаОкончания: "2026-09-12",
        },
      ],
    });
    expect(draft).not.toHaveProperty("ОрганизацияНазначения");
    expect(draft).not.toHaveProperty("destination");
  });
  it("место назначения по-русски и цель — без потери", () => {
    const { draft } = projectHrDraft(
      { "место назначения": "Астана", цель: "Переговоры", сотрудник: "Иван" },
      pub(),
      TRIP,
    );
    expect(draft).toMatchObject({
      СтранаНазначения: "Астана",
      РаботникиОрганизации: [{ Цель: "Переговоры", Сотрудник_Key: "Иван" }],
    });
  });
  it("двойные поля с разными значениями — конфликт, не автовыбор", () => {
    const { issues } = projectHrDraft({ destination: "Астана", СтранаНазначения: "Алматы" }, pub(), TRIP);
    expect(issues.some((i) => i.code === "conflict")).toBe(true);
  });
  it("несколько строк + одиночное значение — ambiguous без разноски", () => {
    const { draft, issues } = projectHrDraft(
      {
        startDate: "2026-09-10",
        РаботникиОрганизации: [{ Сотрудник_Key: "a" }, { Сотрудник_Key: "b" }],
      },
      pub(),
      TRIP,
    );
    expect(issues.some((i) => i.code === "ambiguous")).toBe(true);
    expect(draft.РаботникиОрганизации).toHaveLength(2);
  });
  it("чужой набор не трогаем", () => {
    const d = { employee: "x" };
    expect(projectHrDraft(d, pub(), "Document_РеализацияТоваровУслуг").draft).toBe(d);
  });
});

describe("prepare командировки: read-only сквозной", () => {
  it("«командировка» резолвится, полный черновик даёт предпросмотр с парой и местом", async () => {
    const { f, prepare } = fixture();
    const r = await prepare({
      target: "командировка",
      organization: ORG,
      draft: {
        employee: "Сотрудник Тестовый",
        startDate: "2026-09-10",
        endDate: "2026-09-12",
        destination: "Алматы",
      },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ ready: true });
    expect(f.posts).toHaveLength(0);
    const args = (r.body.writeWith as { args: Record<string, unknown> }).args;
    expect(args.tables).toMatchObject({
      РаботникиОрганизации: [
        {
          Сотрудник_Key: EMP,
          ФизЛицо_Key: FIZ,
          ДатаНачала: "2026-09-10",
          ДатаОкончания: "2026-09-12",
        },
      ],
    });
    expect(args.fields).toMatchObject({ СтранаНазначения: "Алматы" });
    expect(JSON.stringify(args)).not.toContain("ОрганизацияНазначения");
    expect(r.body.questions).toEqual([]);
  });
  it("без сотрудника — вопрос на уточнение, записи нет", async () => {
    const { f, prepare } = fixture();
    const r = await prepare({
      target: "business-trips",
      organization: ORG,
      draft: {
        startDate: "2026-09-10",
        endDate: "2026-09-12",
        destination: "Астана",
      },
    });
    expect(r.status).toBe(200);
    expect(r.body.ready).toBe(false);
    expect(r.body.writeWith).toBeUndefined();
    expect(JSON.stringify(r.body.questions)).toContain("Сотрудник");
    expect(f.posts).toHaveLength(0);
  });
  it("окончание раньше начала — invalid_range", async () => {
    const { prepare } = fixture();
    const r = await prepare({
      target: "business-trips",
      organization: ORG,
      draft: {
        employee: "Сотрудник Тестовый",
        startDate: "2026-09-10",
        endDate: "2026-09-05",
        destination: "Астана",
      },
    });
    expect(JSON.stringify(r.body.questions ?? r.body)).toContain("раньше даты начала");
  });
  it("удаленный сотрудник не подставляется молча", async () => {
    const { prepare } = fixture();
    const r = await prepare({
      target: "business-trips",
      organization: ORG,
      draft: {
        employee: "Удалённый Работник",
        startDate: "2026-09-10",
        endDate: "2026-09-12",
      },
    });
    expect(r.body.ready).toBe(false);
    expect(r.body.writeWith).toBeUndefined();
  });
  it("сотрудник чужой организации не спаривается с нашей", async () => {
    const { prepare } = fixture();
    const r = await prepare({
      target: "business-trips",
      organization: ORG,
      draft: {
        employee: EMP_OTHER,
        startDate: "2026-09-10",
        endDate: "2026-09-12",
      },
    });
    const tables = (
      r.body.writeWith as { args: { tables: Record<string, Array<Record<string, unknown>>> } } | undefined
    )?.args.tables;
    const row = tables?.["РаботникиОрганизации"]?.[0];
    expect(row?.["ФизЛицо_Key"] ?? row?.["Физлицо_Key"]).toBeUndefined();
  });
});
