import { expect, it, vi } from "vitest";
import type { Connection } from "../src/context.js";
import { documentHistory } from "../src/core/prepare/document-history.js";
import {
  assessInvoiceServicePeriod,
  type ServicePeriodInput,
} from "../src/core/prepare/invoice-service-period.js";
import type { EntityMeta, MetaProperty } from "../src/types/odata.js";

type Row = Record<string, unknown>;

// Синтетика: выдуманные GUID, даты и тексты строк — без реальных клиентов и сумм.
const gid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ORG = gid(1);
const CUR = gid(2);
const PARTY = gid(3);
const CONTRACT = gid(4);
const OTHER_CONTRACT = gid(404);
const ITEM = gid(5);
const OTHER_ITEM = gid(6);
const EMPTY_GUID = "00000000-0000-0000-0000-000000000000";

const BILL = "Document_СчетНаОплатуПокупателю";

function metaFor(entitySet: string, fields: Array<[string, string]>, tables: string[] = []): EntityMeta {
  const properties: MetaProperty[] = [
    ...fields.map(([name, type]): MetaProperty => ({
      name,
      type,
      nullable: true,
    })),
    ...tables.map((name): MetaProperty => ({
      name,
      type: `Collection(StandardODATA.${name})`,
      nullable: true,
    })),
  ];
  return {
    entitySet,
    properties,
    entityType: entitySet,
    class: "document",
    shortName: entitySet,
    keys: ["Ref_Key"],
    navigations: [],
  };
}

const BILL_META = metaFor(
  BILL,
  [
    ["Ref_Key", "Edm.Guid"],
    ["Number", "Edm.String"],
    ["Date", "Edm.DateTime"],
    ["Posted", "Edm.Boolean"],
    ["DeletionMark", "Edm.Boolean"],
    ["Организация_Key", "Edm.Guid"],
    ["ВалютаДокумента_Key", "Edm.Guid"],
    ["Контрагент_Key", "Edm.Guid"],
    ["ДоговорКонтрагента_Key", "Edm.Guid"],
  ],
  ["Товары", "Услуги"],
);

const SERVICE_LINE = (content: string, item: string = ITEM, price: number = 10): Row => ({
  Номенклатура_Key: item,
  Содержание: content,
  Количество: 1,
  Цена: price,
  Сумма: price,
});

const billRow = (ref: string, date: string, content: string | null, changes: Row = {}): Row => ({
  Ref_Key: ref,
  Number: "7",
  Date: date,
  Posted: true,
  DeletionMark: false,
  Организация_Key: ORG,
  ВалютаДокумента_Key: CUR,
  Контрагент_Key: PARTY,
  ДоговорКонтрагента_Key: CONTRACT,
  ...(content === null ? {} : { Услуги: [SERVICE_LINE(content)] }),
  ...changes,
});

const draftRow = (ref: string, date: string, content: string, changes: Row = {}): Row => ({
  ...billRow(ref, date, content, { Posted: false }),
  ...changes,
});

const baseInput = (overrides: Partial<ServicePeriodInput> = {}): ServicePeriodInput => ({
  entitySet: BILL,
  sourceDate: "2026-01-20",
  sourceContract: CONTRACT,
  sourceService: ITEM,
  servicesPublished: true,
  posted: [],
  drafts: [],
  ...overrides,
});

it("только непроведённые одной услуги: вопрос, а не «разные услуги»", () => {
  const hint = assessInvoiceServicePeriod(
    baseInput({
      posted: [],
      drafts: [
        draftRow(gid(21), "2025-10-12T10:00:00", "Услуга за ноябрь 2025"),
        draftRow(gid(22), "2025-11-12T10:00:00", "Услуга за декабрь 2025"),
        draftRow(gid(23), "2025-12-12T10:00:00", "Услуга за январь 2026"),
      ],
    }),
  );
  expect(hint.status).toBe("needs_clarification");
  expect(hint.needsClarification).toBe(true);
  expect(hint.proposedPeriod).toBeNull();
  expect(hint.monthForChoice).toBe("2026-02");
  expect(hint.relation).toBe("next-month");
  expect(hint.observed).toHaveLength(3);
  expect(hint.observed.every((o) => o.posted === false)).toBe(true);
  expect(hint.observed[0]).toMatchObject({
    date: "2025-10-12",
    period: "2025-11",
    offset: 1,
  });
  // Вопрос понятный: есть месяц-кандидат и адресат уточнения.
  expect(hint.explanation).toContain("2026-02");
  expect(hint.explanation).toContain("бухгалтера");
  // Чужие тексты и суммы в справку не копируются.
  expect(JSON.stringify(hint)).not.toContain("Услуга за");
});

it("три месяца через год: периоды через декабрь дают вопрос на март", () => {
  const hint = assessInvoiceServicePeriod(
    baseInput({
      sourceDate: "2026-02-20",
      posted: [],
      drafts: [
        draftRow(gid(31), "2025-11-12T10:00:00", "Услуга за декабрь 2025"),
        draftRow(gid(32), "2025-12-12T10:00:00", "Услуга за январь 2026"),
        draftRow(gid(33), "2026-01-12T10:00:00", "Услуга за февраль 2026"),
      ],
    }),
  );
  expect(hint.status).toBe("needs_clarification");
  expect(hint.proposedPeriod).toBeNull();
  expect(hint.monthForChoice).toBe("2026-03");
  expect(hint.explanation).toContain("2026-03");
});

it("разная цена в справках вопросу не мешает, суммы не утекают", () => {
  const hint = assessInvoiceServicePeriod(
    baseInput({
      posted: [],
      drafts: [
        draftRow(gid(41), "2025-10-12T10:00:00", "Услуга за ноябрь 2025", {
          Услуги: [SERVICE_LINE("Услуга за ноябрь 2025", ITEM, 100)],
        }),
        draftRow(gid(42), "2025-11-12T10:00:00", "Услуга за декабрь 2025", {
          Услуги: [SERVICE_LINE("Услуга за декабрь 2025", ITEM, 250)],
        }),
        draftRow(gid(43), "2025-12-12T10:00:00", "Услуга за январь 2026", {
          Услуги: [SERVICE_LINE("Услуга за январь 2026", ITEM, 175)],
        }),
      ],
    }),
  );
  expect(hint.monthForChoice).toBe("2026-02");
  expect(hint.proposedPeriod).toBeNull();
  expect(JSON.stringify(hint)).not.toContain("100");
  expect(JSON.stringify(hint)).not.toContain("250");
});

it("смешанный договор: чужой и пустой не смешиваются, варианта нет", () => {
  const mixed = assessInvoiceServicePeriod(
    baseInput({
      sourceContract: null,
      sourceService: ITEM,
      posted: [],
      drafts: [
        draftRow(gid(51), "2025-10-12T10:00:00", "Услуга за ноябрь 2025"),
        draftRow(gid(52), "2025-11-12T10:00:00", "Услуга за декабрь 2025"),
        draftRow(gid(53), "2025-12-12T10:00:00", "Услуга за январь 2026", {
          ДоговорКонтрагента_Key: OTHER_CONTRACT,
        }),
      ],
    }),
  );
  expect(mixed.status).toBe("needs_clarification");
  expect(mixed.monthForChoice).toBeUndefined();
  expect(mixed.proposedPeriod).toBeNull();
  expect(mixed.explanation).toContain("договор");

  const emptyVsFilled = assessInvoiceServicePeriod(
    baseInput({
      sourceContract: null,
      sourceService: ITEM,
      posted: [],
      drafts: [
        draftRow(gid(54), "2025-10-12T10:00:00", "Услуга за ноябрь 2025"),
        draftRow(gid(55), "2025-11-12T10:00:00", "Услуга за декабрь 2025"),
        draftRow(gid(56), "2025-12-12T10:00:00", "Услуга за январь 2026", {
          ДоговорКонтрагента_Key: EMPTY_GUID,
        }),
      ],
    }),
  );
  expect(emptyVsFilled.monthForChoice).toBeUndefined();
  expect(emptyVsFilled.proposedPeriod).toBeNull();
  expect(emptyVsFilled.explanation).toContain("договор");
});

it("разрыв и конфликт смещений: честная причина без варианта", () => {
  const gap = assessInvoiceServicePeriod(
    baseInput({
      posted: [],
      drafts: [
        draftRow(gid(61), "2025-10-12T10:00:00", "Услуга за ноябрь 2025"),
        draftRow(gid(62), "2025-11-12T10:00:00", "Услуга за декабрь 2025"),
        draftRow(gid(63), "2026-01-12T10:00:00", "Услуга за февраль 2026"),
      ],
    }),
  );
  expect(gap.status).toBe("needs_clarification");
  expect(gap.monthForChoice).toBeUndefined();
  expect(gap.proposedPeriod).toBeNull();
  expect(gap.explanation).toContain("разрыв");

  const conflict = assessInvoiceServicePeriod(
    baseInput({
      posted: [],
      drafts: [
        draftRow(gid(64), "2025-10-12T10:00:00", "Услуга за ноябрь 2025"),
        draftRow(gid(65), "2025-11-12T10:00:00", "Услуга за декабрь 2025"),
        draftRow(gid(66), "2025-12-12T10:00:00", "Услуга за декабрь 2025"),
      ],
    }),
  );
  expect(conflict.monthForChoice).toBeUndefined();
  expect(conflict.proposedPeriod).toBeNull();
  expect(conflict.explanation).toContain("не едина");
});

it("меньше трёх справок и повторы одного месяца: варианта нет", () => {
  const two = assessInvoiceServicePeriod(
    baseInput({
      posted: [],
      drafts: [
        draftRow(gid(71), "2025-11-12T10:00:00", "Услуга за декабрь 2025"),
        draftRow(gid(72), "2025-12-12T10:00:00", "Услуга за январь 2026"),
      ],
    }),
  );
  expect(two.monthForChoice).toBeUndefined();
  expect(two.proposedPeriod).toBeNull();

  const sameMonth = assessInvoiceServicePeriod(
    baseInput({
      posted: [],
      drafts: [
        draftRow(gid(73), "2025-11-05T10:00:00", "Услуга за декабрь 2025"),
        draftRow(gid(74), "2025-11-12T10:00:00", "Услуга за декабрь 2025"),
        draftRow(gid(75), "2025-11-19T10:00:00", "Услуга за декабрь 2025"),
      ],
    }),
  );
  expect(sameMonth.monthForChoice).toBeUndefined();
  expect(sameMonth.proposedPeriod).toBeNull();
});

it("справки двух услуг без услуги источника: честно про несколько услуг", () => {
  const hint = assessInvoiceServicePeriod(
    baseInput({
      sourceService: null,
      posted: [],
      drafts: [
        draftRow(gid(81), "2025-10-12T10:00:00", "Услуга за ноябрь 2025"),
        draftRow(gid(82), "2025-11-12T10:00:00", "Услуга за декабрь 2025", {
          Услуги: [SERVICE_LINE("Услуга за декабрь 2025", OTHER_ITEM)],
        }),
        draftRow(gid(83), "2025-12-12T10:00:00", "Услуга за январь 2026"),
      ],
    }),
  );
  expect(hint.status).toBe("needs_clarification");
  expect(hint.monthForChoice).toBeUndefined();
  expect(hint.proposedPeriod).toBeNull();
  expect(hint.explanation).toContain("разным услугам");
});

it("сквозной prepare: только справки дают вопрос с месяцем-кандидатом", async () => {
  const drafts = [
    draftRow(gid(91), "2025-10-12T10:00:00", "Услуга за ноябрь 2025"),
    draftRow(gid(92), "2025-11-12T10:00:00", "Услуга за декабрь 2025"),
    draftRow(gid(93), "2025-12-12T10:00:00", "Услуга за январь 2026"),
  ];
  const getCollection = vi.fn(async (path: string) =>
    decodeURIComponent(path).includes("Posted eq false") ? { value: drafts } : { value: [] },
  );
  const getMetadata = vi.fn(async () => ({
    entities: new Map([[BILL, BILL_META]]),
  }));
  const conn = {
    client: { getCollection },
    getMetadata,
  } as unknown as Connection;

  const result = await documentHistory(conn, BILL, {
    Date: "2026-01-20",
    Организация_Key: ORG,
    ВалютаДокумента_Key: CUR,
    Контрагент_Key: PARTY,
    ДоговорКонтрагента_Key: CONTRACT,
    Услуги: [{ Номенклатура_Key: ITEM }],
  });
  expect(result?.servicePeriodHint).toMatchObject({
    status: "needs_clarification",
    needsClarification: true,
    proposedPeriod: null,
    monthForChoice: "2026-02",
  });
  expect(result?.servicePeriodHint?.observed.every((o) => o.posted === false)).toBe(true);
  expect(result?.servicePeriodHint?.explanation).toContain("2026-02");
});

it("сквозной prepare: удалённая справка отсекается, двух оставшихся мало", async () => {
  const drafts = [
    draftRow(gid(94), "2025-10-12T10:00:00", "Услуга за ноябрь 2025"),
    draftRow(gid(95), "2025-11-12T10:00:00", "Услуга за декабрь 2025"),
    {
      ...draftRow(gid(96), "2025-12-12T10:00:00", "Услуга за январь 2026"),
      DeletionMark: true,
    },
  ];
  const getCollection = vi.fn(async (path: string) =>
    decodeURIComponent(path).includes("Posted eq false") ? { value: drafts } : { value: [] },
  );
  const getMetadata = vi.fn(async () => ({
    entities: new Map([[BILL, BILL_META]]),
  }));
  const conn = {
    client: { getCollection },
    getMetadata,
  } as unknown as Connection;

  const result = await documentHistory(conn, BILL, {
    Date: "2026-01-20",
    Организация_Key: ORG,
    ВалютаДокумента_Key: CUR,
    Контрагент_Key: PARTY,
    ДоговорКонтрагента_Key: CONTRACT,
    Услуги: [{ Номенклатура_Key: ITEM }],
  });
  expect(result?.servicePeriodHint?.status).toBe("needs_clarification");
  expect(result?.servicePeriodHint?.monthForChoice).toBeUndefined();
  expect(result?.servicePeriodHint?.proposedPeriod).toBeNull();
});
