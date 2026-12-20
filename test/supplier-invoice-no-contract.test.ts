/* eslint-disable @typescript-eslint/no-explicit-any -- разбор structuredContent в проверках */
import { describe, expect, it } from "vitest";
import { EMPTY_GUID } from "../src/odata/guid.js";
import { KZT, type Row } from "./support/fake-1c.js";
import {
  C_KCELL,
  IBAN,
  KCELL,
  KCELL_BIN,
  SI,
  SI_TOOL as T,
  supplierInvoiceFake as setup,
} from "./support/supplier-invoice.js";

type Res = { structuredContent?: any; isError?: boolean; content: Array<{ text?: string }> };
const text = (r: Res) => r.content.map((c) => c.text ?? "").join("\n");
const warnings = (r: Res) => (r.structuredContent?.warnings ?? []) as Array<Record<string, any>>;
const codes = (r: Res) => warnings(r).map((w) => w.code);
const SERVICE = { content: "Услуги связи за ноябрь", amount: 11200, vatRate: "16%" };

describe("счёт поставщика с пустым договором (EMPTY_GUID)", () => {
  it("preview: договор не подбирается, карточка «Без договора» без guid, тенге 1/1, записи нет", async () => {
    const { call, posts } = setup();
    const r = (await call(T, {
      supplier: "Кселл АО",
      contract: EMPTY_GUID,
      incomingNumber: "КС-900",
      lines: [SERVICE],
    })) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    const sc = r.structuredContent;
    expect(sc.ready).not.toBe(false);
    expect(sc.contract).toEqual({ name: "Без договора" });
    expect(sc.payload.ДоговорКонтрагента_Key).toBe(EMPTY_GUID);
    expect(sc.payload.ВалютаДокумента_Key).toBe(KZT);
    expect(sc.payload.КурсВзаиморасчетов).toBe(1);
    expect(sc.payload.КратностьВзаиморасчетов).toBe(1);
    expect(JSON.stringify({ contract: sc.contract, notes: sc.notes })).not.toContain(EMPTY_GUID);
    expect(codes(r)).not.toContain("contract_auto_selected");
    expect(posts).toHaveLength(0);
  });

  it("confirm с operationId: запись без договора, повтор idempotent, справочники не тронуты", async () => {
    const { call, posts, store } = setup();
    const before = store["Catalog_ДоговорыКонтрагентов"]!.length;
    const args = {
      supplier: KCELL_BIN,
      contract: EMPTY_GUID,
      incomingNumber: "КС-901",
      bankAccount: IBAN,
      lines: [SERVICE],
    };
    const p = (await call(T, args)) as Res;
    expect(p.isError, text(p)).toBeFalsy();
    const operationId = p.structuredContent.operationId;
    expect(operationId).toBeTruthy();
    const done = (await call(T, { ...args, confirm: true, operationId })) as Res;
    expect(done.isError, text(done)).toBeFalsy();
    expect(done.structuredContent).toMatchObject({
      created: true,
      posted: false,
      supplier: { ref: KCELL },
      contract: { name: "Без договора" },
    });
    const sent = posts.filter((x) => x.set === SI);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).toMatchObject({ Контрагент_Key: KCELL, Posted: false });
    expect(sent[0]!.body.ДоговорКонтрагента_Key).toBe(EMPTY_GUID);
    expect(store["Catalog_ДоговорыКонтрагентов"]!.length).toBe(before);
    const again = (await call(T, { ...args, confirm: true, operationId })) as Res;
    expect(again.structuredContent).toMatchObject({ replayed: true });
    expect(posts.filter((x) => x.set === SI)).toHaveLength(1);
  });

  it("старое поведение сохранено: без поля — автоподбор живого договора; «Без договора» текстом — живой договор", async () => {
    const auto = (await setup().call(T, { supplier: "Кселл АО", lines: [SERVICE] })) as Res;
    expect(auto.structuredContent.contract).toMatchObject({ ref: C_KCELL, name: "Без договора" });
    const named = (await setup().call(T, {
      supplier: "Кселл АО",
      contract: "Без договора",
      lines: [SERVICE],
    })) as Res;
    expect(named.structuredContent.contract).toMatchObject({ ref: C_KCELL });
    expect(named.structuredContent.payload.ДоговорКонтрагента_Key).toBe(C_KCELL);
  });

  it("пустой guid в обёртке fields тоже означает отсутствие", async () => {
    const r = (await setup().call(T, {
      fields: { Контрагент_Key: "Кселл АО", ДоговорКонтрагента_Key: EMPTY_GUID },
      lines: [SERVICE],
    })) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    expect(r.structuredContent.contract).toEqual({ name: "Без договора" });
    expect((r.structuredContent.lines as Row[]).length).toBeGreaterThan(0);
  });
});
