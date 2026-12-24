import { describe, expect, it } from "vitest";
import { prepareAction } from "../src/core/engine.js";
import { postedTogether, postedTogetherNote } from "../src/odata/linked-tax-invoices.js";
import { baseStore, BUYER, CONTRACT, fake1C, id, KZT, ORG } from "./support/fake-1c.js";

/**
 * 1С проводит счёт-фактуру вместе с её документом-основанием и вместе с ним снимает проведение (опыт 24.12.2026).
 * Команда уходит одна, поэтому о втором документе говорит предпросмотр.
 */

const SALE = "Document_РеализацияТоваровУслуг";
const INVOICE = "Document_СчетФактураВыданный";
const PURCHASE = "Document_ПоступлениеТоваровУслуг";
const RECEIVED = "Document_СчетФактураПолученный";
const DRAFT = id(501);
const POSTED = id(502);

const doc = (n: number, posted: boolean, extra = {}) => ({
  Ref_Key: id(n),
  Number: `0000000${n}`,
  Date: "2026-12-07T10:00:00",
  Posted: posted,
  DeletionMark: false,
  Организация_Key: ORG,
  Контрагент_Key: BUYER,
  ДоговорКонтрагента_Key: CONTRACT,
  ВалютаДокумента_Key: KZT,
  СуммаДокумента: 100,
  ...extra,
});
const basis = (ref: string, set: string) => ({
  ДокументОснование: ref,
  ДокументОснование_Type: `StandardODATA.${set}`,
});

function setup(sale: string, invoice: string) {
  const store = baseStore();
  store[sale] = [doc(501, false), doc(502, true)];
  store[invoice] = [
    doc(601, false, basis(DRAFT, sale)),
    doc(602, true, basis(DRAFT, sale)),
    doc(603, false, { ...basis(DRAFT, sale), DeletionMark: true }),
    doc(604, false, basis(id(509), sale)),
    doc(605, true, basis(POSTED, sale)),
  ];
  return fake1C({ store, writable: true });
}

describe("счёт-фактура, которую 1С проводит вместе с документом", () => {
  it.each([
    [SALE, INVOICE, "sales"],
    [PURCHASE, RECEIVED, "purchases"],
  ])("%s: предпросмотр называет её до согласия", async (sale, invoice, resource) => {
    const { conn, posts } = setup(sale, invoice);
    const found = await postedTogether(conn, sale, DRAFT, true);
    expect(found).toEqual([{ entitySet: invoice, ref: id(601), number: "0000000601", date: "2026-12-07" }]);
    const unpost = await prepareAction({ conn }, resource, POSTED, "unpost");
    expect(unpost.postedTogether).toMatchObject([{ ref: id(605) }]);
    expect(unpost.notes).toEqual([
      "Вместе с документом 1С отменит проведение: счёт-фактура № 605 от 07.12.2026.",
    ]);
    expect(posts).toEqual([]);
  });

  it("без счёта-фактуры, у других видов и при сбое чтения предупреждения нет", async () => {
    const { conn } = setup(SALE, INVOICE);
    expect(await postedTogether(conn, SALE, id(777), true)).toEqual([]);
    expect(await postedTogether(conn, INVOICE, id(601), true)).toEqual([]);
    expect(postedTogetherNote([], true)).toBeUndefined();
    expect(await postedTogether(conn, SALE, "не ссылка", true)).toEqual([]);
  });

  it("проведение и несколько счетов-фактур названы по номерам", () => {
    const row = (number: string) => ({ entitySet: INVOICE, ref: id(1), number, date: "2026-12-07" });
    expect(postedTogetherNote([row("00000000315")], true)).toBe(
      "Вместе с документом 1С проведёт счёт-фактуру № 315 от 07.12.2026.",
    );
    expect(postedTogetherNote([row("1"), row("2")], true)).toContain(
      "счета-фактуры № 1 от 07.12.2026, № 2 от 07.12.2026",
    );
  });
});
