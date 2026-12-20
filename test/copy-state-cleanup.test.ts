import { describe, expect, it, vi } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createServer } from "../src/mcp/server.js";
import { cleanCopyComment, stripForCopy } from "../src/tools/write.js";

/**
 * copy_document: новая копия не наследует прошлое жизненного цикла исходника.
 * Синтетика: в рабочей копии нет evidence и живой базы, поэтому образец —
 * выдуманная реализация с подписанным прошлым (ДатаПодписанияГЗ, Статус,
 * Состояние, отметка «* документ прикреплён» в комментарии).
 */

const SALE = "Document_РеализацияТоваровУслуг";
const SRC = "00000000-0000-4000-8000-000000000021";

const saleSource = (): Record<string, unknown> => ({
  Ref_Key: SRC,
  Number: "0000-000123",
  Date: "2026-10-01T00:00:00",
  Posted: true,
  DeletionMark: false,
  DataVersion: "AAAAAAAAAAA=",
  СсылочныйИдентификатор: "SYNTHETIC-SAMPLE-ONLY",
  // Прошлое жизненного цикла — в копию попадать не должно.
  ДатаПодписанияГЗ: "2026-10-05T00:00:00",
  Статус: "Подписан",
  Состояние: "Отправлен",
  Проведен: true,
  ПометкаУдаления: false,
  Комментарий: "Акт за сентябрь * документ прикреплён",
  // Бизнес-содержимое — копируется.
  Организация_Key: "11111111-1111-4111-8111-111111111111",
  Контрагент_Key: "22222222-2222-4222-8222-222222222222",
  ДоговорКонтрагента_Key: "33333333-3333-4333-8333-333333333333",
  БанковскийСчетОрганизации_Key: "44444444-4444-4444-8444-444444444444",
  Ответственный_Key: "55555555-5555-4555-8555-555555555555",
  ДокументОснование: "66666666-6666-4666-8666-666666666666",
  ДокументОснование_Type: "StandardODATA.Document_СчетНаОплатуПокупателю",
  АдресДоставки: "Выдуманная, 1",
  НомерВходящегоДокумента: "ВХ-9",
  ДатаВходящегоДокумента: "2026-09-28T00:00:00",
  ДатаНачалаОтчетногоПериода: "2026-09-01T00:00:00",
  ДатаОкончанияОтчетногоПериода: "2026-09-30T00:00:00",
  ДоверенностьНомер: "77",
  ДоверенностьДата: "2026-09-29T00:00:00",
  СуммаДокумента: 1000,
  Услуги: [
    {
      LineNumber: "1",
      Номенклатура_Key: "77777777-7777-4777-8777-777777777777",
      Содержание: "Синтетическая услуга",
      Количество: 1,
      Цена: 1000,
      Сумма: 1000,
    },
  ],
});

describe("stripForCopy: прошлое жизненного цикла", () => {
  it("не переносит подписание, регистрацию и отправку", () => {
    const copy = stripForCopy(saleSource());
    for (const key of ["ДатаПодписанияГЗ", "ДатаПодписания", "Статус", "Состояние", "Проведен"]) {
      expect(copy, key).not.toHaveProperty(key);
    }
    expect(copy).not.toHaveProperty("ПометкаУдаления");
  });

  it("сохраняет бизнес-содержимое: основание, договор, счета, банк, строки", () => {
    const copy = stripForCopy(saleSource());
    expect(copy["Организация_Key"]).toBe("11111111-1111-4111-8111-111111111111");
    expect(copy["ДоговорКонтрагента_Key"]).toBe("33333333-3333-4333-8333-333333333333");
    expect(copy["БанковскийСчетОрганизации_Key"]).toBe("44444444-4444-4444-8444-444444444444");
    expect(copy["ДокументОснование"]).toBe("66666666-6666-4666-8666-666666666666");
    expect(copy["ДокументОснование_Type"]).toBe("StandardODATA.Document_СчетНаОплатуПокупателю");
    expect(copy["Ответственный_Key"]).toBe("55555555-5555-4555-8555-555555555555");
    expect(copy["СуммаДокумента"]).toBe(1000);
    expect(copy["Услуги"]).toHaveLength(1);
  });

  it("не трогает бизнес-даты и входящие реквизиты", () => {
    const copy = stripForCopy(saleSource());
    expect(copy["ДатаНачалаОтчетногоПериода"]).toBe("2026-09-01T00:00:00");
    expect(copy["ДатаОкончанияОтчетногоПериода"]).toBe("2026-09-30T00:00:00");
    expect(copy["ДатаВходящегоДокумента"]).toBe("2026-09-28T00:00:00");
    expect(copy["НомерВходящегоДокумента"]).toBe("ВХ-9");
    expect(copy["ДоверенностьНомер"]).toBe("77");
    expect(copy["ДоверенностьДата"]).toBe("2026-09-29T00:00:00");
    expect(copy["АдресДоставки"]).toBe("Выдуманная, 1");
  });
});

describe("cleanCopyComment", () => {
  it("чистая отметка целиком — комментарий уходит", () => {
    expect(cleanCopyComment("* документ прикреплён")).toBe("");
  });

  it("отметка с другим регистром и «е» вместо «ё» — тоже техническая", () => {
    expect(cleanCopyComment("Акт * ДОКУМЕНТ ПРИКРЕПЛЕН.")).toBe("Акт");
  });

  it("пользовательский текст вокруг отметки сохраняется", () => {
    expect(cleanCopyComment("Акт за сентябрь * документ прикреплён")).toBe("Акт за сентябрь");
    expect(stripForCopy(saleSource())["Комментарий"]).toBe("Акт за сентябрь");
  });

  it("обычный комментарий без отметки не меняется", () => {
    expect(cleanCopyComment("Позвонить бухгалтеру")).toBe("Позвонить бухгалтеру");
    expect(stripForCopy({ ...saleSource(), Комментарий: "Позвонить бухгалтеру" })["Комментарий"]).toBe(
      "Позвонить бухгалтеру",
    );
  });

  it("нестроковые значения пропускает как есть", () => {
    expect(cleanCopyComment(undefined)).toBeUndefined();
  });
});

type Tool = {
  handler: (args: Record<string, unknown>, extra: Record<string, unknown>) => Promise<CallToolResult>;
};

const prop = (name: string, type = "Edm.String") => ({ name, type });

function setup(source: Record<string, unknown>) {
  const entities = new Map([
    ["ChartOfAccounts_Типовой", { entitySet: "ChartOfAccounts_Типовой", properties: [] }],
    [
      SALE,
      {
        entitySet: SALE,
        properties: [
          prop("Ref_Key", "Edm.Guid"),
          prop("Date", "Edm.DateTime"),
          prop("Posted", "Edm.Boolean"),
          prop("Комментарий"),
          prop("ДатаПодписанияГЗ", "Edm.DateTime"),
          prop("СуммаДокумента", "Edm.Double"),
        ],
      },
    ],
  ]);
  const prepareCreate = vi.fn(async () => undefined);
  const conn = {
    cfg: { name: "default", writable: true },
    behavior: { writeOperationMarker: false, pageSize: 100, maxRows: 1000 },
    getMetadata: async () => ({ entities }),
    available: async () => new Set(entities.keys()),
    client: {
      prepareCreate,
      getEntity: async () => ({ ...source }),
      getCollection: async () => ({ value: [] }),
    },
  };
  const tools = (
    createServer({ db: () => conn } as never) as unknown as { _registeredTools: Record<string, Tool> }
  )._registeredTools;
  return { copy: tools["write.document.copy_document"]!, prepareCreate };
}

const payloadOf = (prepareCreate: ReturnType<typeof vi.fn>) =>
  prepareCreate.mock.calls[0]![1] as Record<string, unknown>;

describe("write.document.copy_document: новая копия без прошлого", () => {
  it("чистит подписание/состояние и отметку вложения, бизнес-поля и строки оставляет", async () => {
    const { copy, prepareCreate } = setup(saleSource());
    const res = await copy.handler({ entitySet: SALE, ref: SRC, date: "2026-11-01" }, {});
    expect(res.isError).toBeFalsy();
    const payload = payloadOf(prepareCreate);
    expect(payload).not.toHaveProperty("ДатаПодписанияГЗ");
    expect(payload).not.toHaveProperty("Статус");
    expect(payload).not.toHaveProperty("Состояние");
    expect(payload["Комментарий"]).toBe("Акт за сентябрь");
    expect(payload["ДоговорКонтрагента_Key"]).toBe("33333333-3333-4333-8333-333333333333");
    expect(payload["ДокументОснование"]).toBe("66666666-6666-4666-8666-666666666666");
    expect(payload["ДатаНачалаОтчетногоПериода"]).toBe("2026-09-01T00:00:00");
    expect(payload["Posted"]).toBe(false);
    expect(String(payload["Date"]).slice(0, 10)).toBe("2026-11-01");
    expect(payload["Услуги"]).toHaveLength(1);
  });

  it("явные правки пользователя важнее чистки: свою дату подписания и комментарий можно задать", async () => {
    const { copy, prepareCreate } = setup(saleSource());
    const res = await copy.handler(
      {
        entitySet: SALE,
        ref: SRC,
        date: "2026-11-01",
        fields: {
          ДатаПодписанияГЗ: "2026-11-02T00:00:00",
          Комментарий: "своя пометка",
          Статус: "Черновик",
        },
      },
      {},
    );
    expect(res.isError).toBeFalsy();
    const payload = payloadOf(prepareCreate);
    expect(payload["ДатаПодписанияГЗ"]).toBe("2026-11-02T00:00:00");
    expect(payload["Комментарий"]).toBe("своя пометка");
    expect(payload["Статус"]).toBe("Черновик");
  });

  it("служебную идентичность не пишет даже из явных правок", async () => {
    const { copy, prepareCreate } = setup(saleSource());
    const res = await copy.handler(
      {
        entitySet: SALE,
        ref: SRC,
        date: "2026-11-01",
        fields: { Ref_Key: "99999999-9999-4999-8999-999999999999", Number: "0000-1" },
      },
      {},
    );
    expect(res.isError).toBeFalsy();
    const payload = payloadOf(prepareCreate);
    expect(payload).not.toHaveProperty("Ref_Key");
    expect(payload).not.toHaveProperty("Number");
  });
});

it("preserves unrelated dates, business states and free-form comments verbatim", () => {
  const source = {
    Статус: "НаСкладе",
    ДатаПодписанияДоговора: "2026-12-01T02:10:00",
    Комментарий: "Строка  1\n* документ прикреплён бухгалтером   позднее",
  };
  expect(stripForCopy(source)).toEqual(source);
  expect(cleanCopyComment("Описание\n* документ прикреплён\nПродолжение")).toBe("Описание\n\nПродолжение");
});
