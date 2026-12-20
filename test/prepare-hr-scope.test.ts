import { expect, it, describe } from "vitest";
import { dispatch } from "../src/rest/router.js";
import { connectionToolCaller, toolWriteCaller } from "../src/rest/tool-caller.js";
import { getResource } from "../src/core/registry/index.js";
import { fake1C, baseStore, id, ORG, type Store } from "./support/fake-1c.js";
import { MemoryOperationStore } from "../src/core/operation-store.js";
import { projectHrDraft, type HrPublished } from "../src/core/prepare/hr-projection.js";

/**
 * Границы HR-участка prepare (Document_КомандировкиОрганизаций и смежные кадровые
 * наборы): только синтетика, без сети. Проверяет то, чего нет в prepare-hr-trip:
 * реальность ресурсов, работу проектора на перемещениях/увольнениях, отсутствие
 * мутаций входа и разноса значений, блокировки готовности.
 */

const TRIP = "Document_КомандировкиОрганизаций";
const TRANSFER = "Document_КадровоеПеремещениеОрганизаций";
const DISMISSAL = "Document_УвольнениеИзОрганизаций";
const EMP_SET = "Catalog_СотрудникиОрганизаций";
const FIZ_SET = "Catalog_ФизическиеЛица";
const ORG2 = id(21);
const EMP = id(31);
const EMP_OTHER = id(33);
const FIZ = id(34);
const FIZ_OTHER = id(35);
const DUP1 = id(36);
const DUP2 = id(37);
const DUP_FIZ1 = id(38);
const DUP_FIZ2 = id(39);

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
    { Ref_Key: DUP_FIZ1, Description: "Иванов Иван", DeletionMark: false },
    { Ref_Key: DUP_FIZ2, Description: "Иванов Иван", DeletionMark: false },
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
      Ref_Key: EMP_OTHER,
      Description: "Чужой Человек",
      Организация_Key: ORG2,
      Физлицо_Key: FIZ_OTHER,
      DeletionMark: false,
      IsFolder: false,
    },
    {
      Ref_Key: DUP1,
      Description: "Иванов Иван",
      Организация_Key: ORG,
      Физлицо_Key: DUP_FIZ1,
      DeletionMark: false,
      IsFolder: false,
    },
    {
      Ref_Key: DUP2,
      Description: "Иванов Иван",
      Организация_Key: ORG,
      Физлицо_Key: DUP_FIZ2,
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
  [`${TRIP}_РаботникиОрганизации`]: {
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

describe("HR scope: ресурсы реальны", () => {
  it("кадровые документы и справочники резолвятся в ожидаемые наборы 1С", () => {
    expect(getResource("hirings")?.onecNames).toContain("Document_ПриемНаРаботуВОрганизацию");
    expect(getResource("business-trips")?.onecNames).toContain("Document_КомандировкиОрганизаций");
    expect(getResource("transfers")?.onecNames).toContain("Document_КадровоеПеремещениеОрганизаций");
    expect(getResource("dismissals")?.onecNames).toContain("Document_УвольнениеИзОрганизаций");
    expect(getResource("employees")?.onecNames).toContain("Catalog_СотрудникиОрганизаций");
    expect(getResource("individuals")?.onecNames).toContain("Catalog_ФизическиеЛица");
  });
  it("приём на работу только читается: prepare не падает с 404, а просит действие", async () => {
    const { f, prepare } = fixture();
    const r = await prepare({
      target: "прием на работу",
      organization: ORG,
      draft: {},
    });
    expect(r.status).toBe(200);
    expect(r.body.ready).toBe(false);
    expect(f.posts).toHaveLength(0);
  });
});

describe("projectHrDraft: границы участков", () => {
  it("перемещение: естественные имена → строки без вложенного tables", () => {
    const { draft, issues } = projectHrDraft(
      { employee: "Иван", startDate: "2026-09-10" },
      {
        header: new Set(["Организация_Key"]),
        tables: new Map([["РаботникиОрганизации", new Set(["Сотрудник_Key", "ДатаНачала"])]]),
      },
      TRANSFER,
    );
    expect(issues).toEqual([]);
    expect(draft.РаботникиОрганизации).toEqual([{ Сотрудник_Key: "Иван", ДатаНачала: "2026-09-10" }]);
    expect(draft).not.toHaveProperty("tables");
  });
  it("увольнение: дата увольнения в своей колонке", () => {
    const { draft, issues } = projectHrDraft(
      { сотрудник: "Иван", dismissalDate: "2026-09-12" },
      {
        header: new Set(["Организация_Key"]),
        tables: new Map([["РаботникиОрганизации", new Set(["Сотрудник_Key", "ДатаУвольнения"])]]),
      },
      DISMISSAL,
    );
    expect(issues).toEqual([]);
    expect(draft.РаботникиОрганизации).toEqual([{ Сотрудник_Key: "Иван", ДатаУвольнения: "2026-09-12" }]);
  });
  it("вход не мутируется, включая вложенный вид", () => {
    const input = {
      employee: "Иван",
      tables: {
        РаботникиОрганизации: [{ Сотрудник_Key: "a", ДатаНачала: "2026-09-10" }],
      },
    };
    const before = JSON.parse(JSON.stringify(input));
    projectHrDraft(input, pub(), TRIP);
    expect(input).toEqual(before);
  });
  it("вложенный вход читается, а пишется только каноника", () => {
    const { draft, issues } = projectHrDraft(
      {
        tables: {
          РаботникиОрганизации: [{ Сотрудник_Key: "a", ДатаНачала: "2026-09-10" }],
        },
      },
      pub(),
      TRIP,
    );
    expect(issues).toEqual([]);
    expect(draft.РаботникиОрганизации).toEqual([{ Сотрудник_Key: "a", ДатаНачала: "2026-09-10" }]);
    expect(draft).not.toHaveProperty("tables");
  });
  it("строки не теряются и не сливаются", () => {
    const rows = [
      { Сотрудник_Key: "a", ДатаНачала: "2026-09-10" },
      { Сотрудник_Key: "b", ДатаНачала: "2026-09-11" },
    ];
    const { draft } = projectHrDraft({ РаботникиОрганизации: rows }, pub(), TRIP);
    expect(draft.РаботникиОрганизации).toEqual(rows);
  });
  it("физлицо и сотрудник не путаются", () => {
    const byPerson = projectHrDraft({ физлицо: "Иван" }, pub(), TRIP);
    expect(byPerson.draft.РаботникиОрганизации).toEqual([{ ФизЛицо_Key: "Иван" }]);
    const byEmployee = projectHrDraft({ employee: "Иван" }, pub(), TRIP);
    expect(byEmployee.draft.РаботникиОрганизации).toEqual([{ Сотрудник_Key: "Иван" }]);
    expect(byEmployee.draft.РаботникиОрганизации?.[0]).not.toHaveProperty("ФизЛицо_Key");
  });
  it("алиасы места и принимающей стороны не меняются местами", () => {
    const { draft } = projectHrDraft({ hostOrganization: "ТОО Приём", destination: "Алматы" }, pub(), TRIP);
    expect(draft).toMatchObject({
      СтранаНазначения: "Алматы",
      ОрганизацияНазначения: "ТОО Приём",
    });
  });
});

describe("prepare: блокировки готовности", () => {
  it("сотрудник чужой организации — ready false, записи нет", async () => {
    const { f, prepare } = fixture();
    const r = await prepare({
      target: "business-trips",
      organization: ORG,
      draft: {
        employee: EMP_OTHER,
        startDate: "2026-09-10",
        endDate: "2026-09-12",
      },
    });
    expect(r.status).toBe(200);
    expect(r.body.ready).toBe(false);
    expect(r.body.writeWith).toBeUndefined();
    expect(f.posts).toHaveLength(0);
  });
  it("два сотрудника с одинаковой фамилией — выбор, а не молчаливая подстановка", async () => {
    const { f, prepare } = fixture();
    const r = await prepare({
      target: "business-trips",
      organization: ORG,
      draft: {
        employee: "Иванов Иван",
        startDate: "2026-09-10",
        endDate: "2026-09-12",
      },
    });
    expect(r.status).toBe(200);
    expect(r.body.ready).toBe(false);
    expect(r.body.writeWith).toBeUndefined();
    expect(JSON.stringify(r.body.questions)).toContain("Иванов Иван");
    expect(f.posts).toHaveLength(0);
  });
  it("несогласованная пара сотрудник/физлицо — конфликт, записи нет", async () => {
    const { f, prepare } = fixture();
    const r = await prepare({
      target: "business-trips",
      organization: ORG,
      draft: {
        РаботникиОрганизации: [
          {
            Сотрудник_Key: EMP,
            ФизЛицо_Key: FIZ_OTHER,
            ДатаНачала: "2026-09-10",
            ДатаОкончания: "2026-09-12",
          },
        ],
      },
    });
    expect(r.status).toBe(200);
    expect(r.body.ready).toBe(false);
    expect(r.body.writeWith).toBeUndefined();
    expect(JSON.stringify(r.body.questions)).toContain("из разных пар");
    expect(f.posts).toHaveLength(0);
  });
  it("место назначения числом — invalid_type, записи нет", async () => {
    const { f, prepare } = fixture();
    const r = await prepare({
      target: "business-trips",
      organization: ORG,
      draft: {
        employee: "Сотрудник Тестовый",
        startDate: "2026-09-10",
        endDate: "2026-09-12",
        destination: 42,
      },
    });
    expect(r.status).toBe(200);
    expect(r.body.ready).toBe(false);
    expect(r.body.writeWith).toBeUndefined();
    expect(JSON.stringify(r.body.questions)).toContain("текстом");
    expect(f.posts).toHaveLength(0);
  });
  it("некалендарная дата начала — invalid_date, записи нет", async () => {
    const { f, prepare } = fixture();
    const r = await prepare({
      target: "business-trips",
      organization: ORG,
      draft: {
        employee: "Сотрудник Тестовый",
        startDate: "32.13.2026",
        endDate: "2026-09-12",
      },
    });
    expect(r.status).toBe(200);
    expect(r.body.ready).toBe(false);
    expect(r.body.writeWith).toBeUndefined();
    expect(JSON.stringify(r.body.questions)).toContain("ДатаНачала");
    expect(f.posts).toHaveLength(0);
  });
});
