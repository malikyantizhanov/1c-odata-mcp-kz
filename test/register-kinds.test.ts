import { describe, expect, it } from "vitest";
import type { Connection } from "../src/context.js";
import { checkObject } from "../src/core/readback.js";
import { getDocumentMovements } from "../src/odata/movements.js";
import { KNOWN_REGISTERS, REGISTERS_BY_DOCUMENT, writesTo } from "../src/odata/register-kinds.js";
import { trackWritten, noteSent } from "../src/odata/written.js";
import { readRegisters } from "../src/tools/registers.js";

const PAYMENT = "Document_ПлатежноеПоручениеИсходящее";
const REF = "11111111-1111-4111-8111-111111111111";
const LEDGER = "AccountingRegister_Типовой";
const OWN = "InformationRegister_ДополнениеБазы";

/** База со всеми известными регистрами и одним своим: по каждому считается число чтений. */
function base() {
  const reads: string[] = [];
  const sets = [...KNOWN_REGISTERS, OWN].map((name) => `${name}_RecordType`);
  const conn = {
    cfg: { name: "база" },
    getMetadata: async () => ({
      entities: new Map(sets.map((set) => [set, { entitySet: set, properties: [{ name: "Recorder" }] }])),
    }),
    client: {
      getCollection: async (path: string) => {
        reads.push(
          decodeURIComponent(path)
            .split("?")[0]!
            .replace(/_RecordType$/, ""),
        );
        return { value: [] };
      },
      readAssigned: async () => ({ Ref_Key: REF, Posted: true, DeletionMark: false, DataVersion: "AA==" }),
    },
  } as unknown as Connection;
  return { conn, reads };
}

describe("регистры вида документа", () => {
  it("сверка платежа читает только его регистры и незнакомые регистры базы", async () => {
    const { conn, reads } = base();
    const found = await getDocumentMovements(conn, PAYMENT, REF, { ofKind: true });
    expect(reads.sort()).toEqual([...new Set([...REGISTERS_BY_DOCUMENT[PAYMENT]!, OWN])].sort());
    expect(reads.length).toBeLessThan(25);
    expect(found.checkedRegisters).toContain(LEDGER);
    expect(found.registersChecked).toBe(found.checkedRegisters!.length);
  });

  it("вид операции отсекает зарплатные регистры, незнакомая операция — нет", async () => {
    const read = async (operation: string) => {
      const { conn, reads } = base();
      await getDocumentMovements(conn, PAYMENT, REF, { ofKind: true, operation });
      return reads.filter((r) => r !== OWN).sort();
    };
    const ledgers = ["AccountingRegister_Налоговый", LEDGER];
    expect(await read("ОплатаПоставщику")).toEqual([...ledgers, "AccumulationRegister_ОплатаСчетов"]);
    expect(await read("ПеречислениеПенсионныхВзносов")).toContain("AccumulationRegister_ОПВРасчетыСФондами");
    expect(await read("НоваяОперация")).toEqual([...REGISTERS_BY_DOCUMENT[PAYMENT]!].sort());
  });

  it("обычное чтение движений, ручная операция и незнакомый вид проверяют всю базу", async () => {
    for (const [kind, ofKind] of [
      [PAYMENT, false],
      ["Document_ОперацияБух", true],
      ["Document_КорректировкаЗаписейРегистров", true],
      ["Document_СвойДокумент", true],
    ] as const) {
      const { conn, reads } = base();
      await getDocumentMovements(conn, kind, REF, { ofKind });
      expect(reads, kind).toHaveLength(KNOWN_REGISTERS.length + 1);
    }
  });

  it("бухгалтерский регистр проверяется всегда, а у счёта-фактуры — и регистры НДС", () => {
    for (const kind of Object.keys(REGISTERS_BY_DOCUMENT)) expect(writesTo(kind, LEDGER), kind).toBe(true);
    for (const vat of [
      "AccumulationRegister_НДСКВозмещению",
      "AccumulationRegister_СведенияСчетовФактурПолученных",
    ])
      expect(writesTo("Document_СчетФактураПолученный", vat)).toBe(true);
    expect(writesTo("Document_СчетФактураВыданный", "AccumulationRegister_НДС")).toBe(true);
  });

  it("бухгалтерский регистр не опубликован: отказ назван в ответе и не остаётся необработанным", async () => {
    const unhandled: unknown[] = [];
    const note = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", note);
    const { conn } = base();
    conn.getMetadata = async () => ({ entities: new Map() }) as never;
    conn.available = async () => new Set();
    const got = await readRegisters(conn, PAYMENT, REF);
    await new Promise((r) => setTimeout(r, 20));
    process.off("unhandledRejection", note);
    expect(got.postings).toHaveProperty("error");
    expect(got.movements).toMatchObject({ registersChecked: 0 });
    expect(unhandled).toEqual([]);
  });

  it("внутри операции движения читаются один раз, после следующей записи — заново", async () => {
    const { conn, reads } = base();
    const path = `${PAYMENT}(guid'${REF}')/Post()`;
    await trackWritten(async () => {
      noteSent(path, "POST", undefined)(true);
      await readRegisters(conn, PAYMENT, REF);
      const once = reads.length;
      await checkObject(
        conn,
        { entitySet: PAYMENT, ref: REF, ops: ["post"], fields: { Posted: true } },
        undefined,
        Date.now() + 5000,
      );
      expect(reads.length).toBe(once);
      noteSent(path.replace("/Post", "/Unpost"), "POST", undefined)(true);
      await readRegisters(conn, PAYMENT, REF);
      expect(reads.length).toBe(once * 2);
    });
  });
});
