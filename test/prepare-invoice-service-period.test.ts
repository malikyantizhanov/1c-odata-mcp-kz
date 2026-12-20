import { expect, it, vi } from "vitest";
import { decode, encode } from "@toon-format/toon";
import type { Connection } from "../src/context.js";
import { documentHistory } from "../src/core/prepare/document-history.js";
import {
  assessInvoiceServicePeriod,
  isCustomerInvoiceSet,
  parseServicePeriodText,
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
const ITEM = gid(5);
const OTHER_ITEM = gid(6);
const OTHER_PARTY = gid(7);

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

const SERVICE_LINE = (content: string, item: string = ITEM): Row => ({
  Номенклатура_Key: item,
  Содержание: content,
  Количество: 1,
  Цена: 10,
  Сумма: 10,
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

const billSource = (date: string, changes: Row = {}): Row => ({
  Date: date,
  Организация_Key: ORG,
  ВалютаДокумента_Key: CUR,
  Контрагент_Key: PARTY,
  ДоговорКонтрагента_Key: CONTRACT,
  Услуги: [{ Номенклатура_Key: ITEM }],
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

const periodDoc = (date: string, period: string, posted = true): Row =>
  billRow(gid(100 + (Math.abs(hash(date + period)) % 800)), `${date}T10:00:00`, `Услуга за ${period}`, {
    Posted: posted,
  });

const hash = (s: string): number => [...s].reduce((a, c) => a + c.charCodeAt(0), 0);

it("парсит явный месяц и год, неоднозначное отбрасывает", () => {
  expect(parseServicePeriodText("Услуга за ноябрь 2025 г.")).toBe("2025-11");
  expect(parseServicePeriodText("ДЕКАБРЬ 2025")).toBe("2025-12");
  expect(parseServicePeriodText("январь 2026")).toBe("2026-01");
  expect(parseServicePeriodText("01.2026")).toBe("2026-01");
  expect(parseServicePeriodText("2026-02")).toBe("2026-02");
  expect(parseServicePeriodText("за май 2026")).toBe("2026-05");
  // Нет года — не факт.
  expect(parseServicePeriodText("услуга за ноябрь")).toBeNull();
  expect(parseServicePeriodText("")).toBeNull();
  expect(parseServicePeriodText(42)).toBeNull();
  // Два разных месяца/года — неоднозначность, не гипотеза.
  expect(parseServicePeriodText("ноябрь 2025, декабрь 2025")).toBeNull();
  expect(parseServicePeriodText("январь 2025 и февраль 2026")).toBeNull();
  expect(parseServicePeriodText("01.2026 и 02.2026")).toBeNull();
});

it("не применяется к другим видам", () => {
  expect(isCustomerInvoiceSet(BILL)).toBe(true);
  expect(isCustomerInvoiceSet("Document_СчетНаОплатуПоставщика")).toBe(false);
  expect(isCustomerInvoiceSet("Document_РеализацияТоваровУслуг")).toBe(false);
  const hint = assessInvoiceServicePeriod(baseInput({ entitySet: "Document_РеализацияТоваровУслуг" }));
  expect(hint.status).toBe("not_applicable");
  expect(hint.proposedPeriod).toBeNull();
});

it("без публикации Услуг и без даты — insufficient_context, без гипотез", () => {
  const noTable = assessInvoiceServicePeriod(baseInput({ servicesPublished: false }));
  expect(noTable.status).toBe("insufficient_context");
  expect(noTable.proposedPeriod).toBeNull();
  const noDate = assessInvoiceServicePeriod(baseInput({ sourceDate: null }));
  expect(noDate.status).toBe("insufficient_context");
  expect(noDate.proposedPeriod).toBeNull();
});

it("три подряд месяца со связью +1 через год дают предложение", () => {
  const hint = assessInvoiceServicePeriod(
    baseInput({
      posted: [
        billRow(gid(11), "2025-10-12T10:00:00", "Услуга за ноябрь 2025"),
        billRow(gid(12), "2025-11-12T10:00:00", "Услуга за декабрь 2025"),
        billRow(gid(13), "2025-12-12T10:00:00", "Услуга за январь 2026"),
      ],
    }),
  );
  expect(hint.status).toBe("proposed");
  expect(hint.needsClarification).toBe(false);
  expect(hint.relation).toBe("next-month");
  expect(hint.proposedPeriod).toBe("2026-02");
  expect(hint.repeat.status).toBe("none");
  expect(hint.observed).toHaveLength(3);
  expect(hint.observed[0]).toMatchObject({
    date: "2025-10-12",
    period: "2025-11",
    offset: 1,
  });
  // Тексты строк и суммы в подсказку не копируются.
  expect(JSON.stringify(hint)).not.toContain("Услуга за");
});

it("повтор предлагаемого периода требует уточнения", () => {
  const hint = assessInvoiceServicePeriod(
    baseInput({
      sourceDate: "2025-12-20",
      posted: [
        billRow(gid(11), "2025-10-12T10:00:00", "Услуга за ноябрь 2025"),
        billRow(gid(12), "2025-11-12T10:00:00", "Услуга за декабрь 2025"),
        billRow(gid(13), "2025-12-12T10:00:00", "Услуга за январь 2026"),
      ],
    }),
  );
  expect(hint.status).toBe("needs_clarification");
  expect(hint.proposedPeriod).toBe("2026-01");
  expect(hint.repeat.status).toBe("same_period_found");
  expect(hint.repeat.detail).toContain("2026-01");
});

it("двух месяцев мало, разрыв и конфликт смещений блокируют предложение", () => {
  const two = assessInvoiceServicePeriod(
    baseInput({
      posted: [
        billRow(gid(11), "2025-11-12T10:00:00", "Услуга за декабрь 2025"),
        billRow(gid(12), "2025-12-12T10:00:00", "Услуга за январь 2026"),
      ],
    }),
  );
  expect(two.status).toBe("needs_clarification");
  expect(two.proposedPeriod).toBeNull();

  const gap = assessInvoiceServicePeriod(
    baseInput({
      posted: [
        billRow(gid(11), "2025-10-12T10:00:00", "Услуга за ноябрь 2025"),
        billRow(gid(12), "2025-12-12T10:00:00", "Услуга за январь 2026"),
        billRow(gid(13), "2026-01-12T10:00:00", "Услуга за февраль 2026"),
      ],
    }),
  );
  expect(gap.status).toBe("needs_clarification");
  expect(gap.proposedPeriod).toBeNull();

  const conflict = assessInvoiceServicePeriod(
    baseInput({
      posted: [
        billRow(gid(11), "2025-10-12T10:00:00", "Услуга за ноябрь 2025"),
        billRow(gid(12), "2025-11-12T10:00:00", "Услуга за декабрь 2025"),
        billRow(gid(13), "2025-12-12T10:00:00", "Услуга за декабрь 2025"),
      ],
    }),
  );
  expect(conflict.status).toBe("needs_clarification");
  expect(conflict.proposedPeriod).toBeNull();
  expect(conflict.relation).toBeNull();
});

it("один месяц трижды — не три разных подряд", () => {
  const hint = assessInvoiceServicePeriod(
    baseInput({
      posted: [
        billRow(gid(11), "2025-11-05T10:00:00", "Услуга за декабрь 2025"),
        billRow(gid(12), "2025-11-12T10:00:00", "Услуга за декабрь 2025"),
        billRow(gid(13), "2025-11-19T10:00:00", "Услуга за декабрь 2025"),
      ],
    }),
  );
  expect(hint.status).toBe("needs_clarification");
  expect(hint.proposedPeriod).toBeNull();
});

it("неоднозначные, многоуслуговые и чужие документы исключаются с расхождениями", () => {
  const hint = assessInvoiceServicePeriod(
    baseInput({
      posted: [
        billRow(gid(11), "2025-10-12T10:00:00", "Услуга за ноябрь 2025"),
        billRow(gid(12), "2025-11-12T10:00:00", "Услуга за декабрь 2025"),
        // Две строки с разными периодами — неоднозначность.
        {
          ...billRow(gid(13), "2025-12-12T10:00:00", null),
          Услуги: [SERVICE_LINE("Услуга за декабрь 2025"), SERVICE_LINE("Услуга за январь 2026")],
        },
        // Другая услуга и другой договор — вне области.
        billRow(gid(14), "2025-12-13T10:00:00", "Услуга за январь 2026", {
          Услуги: [SERVICE_LINE("Услуга за январь 2026", OTHER_ITEM)],
        }),
        billRow(gid(15), "2025-12-14T10:00:00", "Услуга за январь 2026", {
          ДоговорКонтрагента_Key: gid(400),
        }),
      ],
    }),
  );
  expect(hint.status).toBe("needs_clarification");
  expect(hint.proposedPeriod).toBeNull();
  expect(hint.discrepancies.length).toBeGreaterThan(0);
  // Чужие тексты и суммы не утекают в расхождения.
  expect(JSON.stringify(hint.discrepancies)).not.toContain("Услуга за");
});

it("непроведённые не считаются опорой и не разрешают действия", () => {
  const hint = assessInvoiceServicePeriod(
    baseInput({
      posted: [
        billRow(gid(11), "2025-11-12T10:00:00", "Услуга за декабрь 2025"),
        billRow(gid(12), "2025-12-12T10:00:00", "Услуга за январь 2026"),
      ],
      drafts: [
        {
          ...billRow(gid(21), "2025-10-12T10:00:00", "Услуга за ноябрь 2025"),
          Posted: false,
        },
        {
          ...billRow(gid(22), "2025-09-12T10:00:00", "Услуга за октябрь 2025"),
          Posted: false,
        },
        {
          ...billRow(gid(23), "2025-08-12T10:00:00", "Услуга за сентябрь 2025"),
          Posted: false,
        },
      ],
    }),
  );
  expect(hint.status).toBe("needs_clarification");
  expect(hint.proposedPeriod).toBeNull();
  expect(hint.observed.some((o) => o.posted === false)).toBe(true);
});

it("без явных периодов — no_evidence без выдуманных дат", () => {
  const hint = assessInvoiceServicePeriod(
    baseInput({
      posted: [billRow(gid(11), "2025-12-12T10:00:00", "Услуга без даты")],
      drafts: [],
    }),
  );
  expect(hint.status).toBe("no_evidence");
  expect(hint.proposedPeriod).toBeNull();
  expect(hint.repeat.status).toBe("unknown");
});

it("подсказка переживает TOON без потерь", () => {
  const hint = assessInvoiceServicePeriod(
    baseInput({
      posted: [
        billRow(gid(11), "2025-10-12T10:00:00", "Услуга за ноябрь 2025"),
        billRow(gid(12), "2025-11-12T10:00:00", "Услуга за декабрь 2025"),
        billRow(gid(13), "2025-12-12T10:00:00", "Услуга за январь 2026"),
      ],
    }),
  );
  const body = { servicePeriodHint: hint, n: 1.5, s: "текст" };
  const json = JSON.stringify(body);
  const toon = encode(JSON.parse(json));
  const back = decode(Buffer.from(toon).toString("utf8"), { strict: true });
  expect(back).toEqual(JSON.parse(json));
});

it("сквозной prepare: устойчивая история даёт предложение без новых запросов", async () => {
  const rows = [
    billRow(gid(11), "2025-10-12T10:00:00", "Услуга за ноябрь 2025"),
    billRow(gid(12), "2025-11-12T10:00:00", "Услуга за декабрь 2025"),
    billRow(gid(13), "2025-12-12T10:00:00", "Услуга за январь 2026"),
  ];
  const getCollection = vi.fn(async () => ({ value: rows }));
  const getMetadata = vi.fn(async () => ({
    entities: new Map([[BILL, BILL_META]]),
  }));
  const conn = {
    client: { getCollection },
    getMetadata,
  } as unknown as Connection;

  const result = await documentHistory(conn, BILL, billSource("2026-01-20"));
  expect(getCollection).toHaveBeenCalledTimes(1);
  expect(result?.documentHistory.status).toBe("found");
  expect(result?.servicePeriodHint).toMatchObject({
    status: "proposed",
    relation: "next-month",
    proposedPeriod: "2026-02",
  });
  expect(result?.servicePeriodHint?.needsClarification).toBe(false);
});

it("сквозной prepare: только непроведённые справки — уточнить, период не предлагать", async () => {
  const drafts = [
    {
      ...billRow(gid(21), "2025-10-12T10:00:00", "Услуга за ноябрь 2025"),
      Posted: false,
    },
    {
      ...billRow(gid(22), "2025-11-12T10:00:00", "Услуга за декабрь 2025"),
      Posted: false,
    },
    {
      ...billRow(gid(23), "2025-12-12T10:00:00", "Услуга за январь 2026"),
      Posted: false,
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

  const result = await documentHistory(conn, BILL, billSource("2026-01-20"));
  expect(getCollection).toHaveBeenCalledTimes(2);
  expect(result?.relatedDrafts).toHaveLength(3);
  expect(result?.servicePeriodHint).toMatchObject({
    status: "needs_clarification",
    proposedPeriod: null,
  });
  expect(result?.servicePeriodHint?.observed.some((o) => o.posted === false)).toBe(true);
});

it("сквозной prepare: чужой вид — ключа справки нет, отказ — явный статус", async () => {
  const otherMeta = metaFor(
    "Document_РеализацияТоваровУслуг",
    [
      ["Ref_Key", "Edm.Guid"],
      ["Number", "Edm.String"],
      ["Date", "Edm.DateTime"],
      ["Posted", "Edm.Boolean"],
      ["DeletionMark", "Edm.Boolean"],
      ["Организация_Key", "Edm.Guid"],
      ["ВалютаДокумента_Key", "Edm.Guid"],
      ["Контрагент_Key", "Edm.Guid"],
    ],
    ["Товары"],
  );
  const getCollection = vi.fn(async () => ({ value: [] }));
  const getMetadata = vi.fn(async () => ({
    entities: new Map([[otherMeta.entitySet, otherMeta]]),
  }));
  const conn = {
    client: { getCollection },
    getMetadata,
  } as unknown as Connection;

  const ok = await documentHistory(conn, otherMeta.entitySet, {
    Date: "2026-12-10T12:00:00",
    Организация_Key: ORG,
    ВалютаДокумента_Key: CUR,
    Контрагент_Key: OTHER_PARTY,
  });
  expect(ok?.documentHistory.status).toBe("none");
  expect(ok?.servicePeriodHint).toBeUndefined();

  const noOrg = await documentHistory(conn, BILL, { Date: "2026-01-20" });
  expect(noOrg?.documentHistory.status).toBe("insufficient_context");
  expect(noOrg?.servicePeriodHint?.status).toBe("insufficient_context");
  expect(noOrg?.servicePeriodHint?.proposedPeriod).toBeNull();
});

it("periodDoc покрывает соседние формы через явную датовку", () => {
  // Вспомогательный конструктор держит явный месяц и год в строке.
  const row = periodDoc("2025-12-05", "январь 2026");
  const hint = assessInvoiceServicePeriod(baseInput({ posted: [row], sourceDate: "2025-12-20" }));
  expect(hint.observed).toMatchObject([{ date: "2025-12-05", period: "2026-01", offset: 1 }]);
  expect(hint.status).toBe("needs_clarification");
});
