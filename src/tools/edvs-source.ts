import type { Connection } from "../context.js";
import { InputError } from "../errors.js";
import { fingerprintWriteInput } from "../odata/write-operation-context.js";
import { ODataError } from "../odata/errors.js";
import type { JournalEntry } from "../odata/write-journal.js";
import type { ODataEntity as Row } from "../types/odata.js";
import { existingEdvs, getRow } from "./edvs-data.js";
import { EDVS, ITEMS, SOURCES, ref, rows, str, typeOf } from "./edvs-plan.js";

export function productSource(doc: Row, row: Row): Row {
  return {
    Description: "ЭДВС/" + str(row.ТоварНаименование) + "/" + str(row.КодТНВЭД),
    Номенклатура: row.Товар,
    Номенклатура_Type: row.Товар_Type,
    ДокументПартии: doc.Ref_Key,
    ДокументПартии_Type: typeOf(EDVS),
    ТипПроисхождения: "Производство",
    ГСВСТоварПартии: row.СоставнойКодГСВС,
    ГСВС_Key: row.ГСВС_Key,
    КодТНВЭД: row.КодТНВЭД,
    СтранаПроисхожденияТовара_Key: row.СтранаПроисхожденияТовара_Key,
    ТипПошлины: row.ТипПошлины,
    GTIN: row.GTIN,
  };
}

export class InvalidEdvsSource extends InputError {}

export function requireSource(source: Row, wanted: Row) {
  if (
    source.DeletionMark ||
    Object.keys(wanted).some((k) => k !== "Description" && str(source[k]) !== str(wanted[k]))
  )
    throw new InvalidEdvsSource(
      "Источник изделия в 1С расходится с реквизитами ЭДВС. Проверьте партию изделия.",
    );
}

export class DuplicateEdvs extends InputError {}

export function describe(doc: Row) {
  return "№ " + (str(doc.Number) || str(doc.Ref_Key)) + " от " + str(doc.Date);
}

export function unique(docs: Row[], ownRef?: string) {
  if (docs.length > 1) {
    const own = docs.find((doc) => ownRef && doc.Ref_Key === ownRef && doc.Posted === false);
    const instruction = own
      ? " Пометьте на удаление созданный агентом черновик " + describe(own) + " (ссылка " + ownRef + ")."
      : " Сверьте документы в 1С перед выбором дубля.";
    throw new DuplicateEdvs(
      "По одной комплектации найдено несколько ЭДВС (" +
        docs.length +
        "): " +
        docs.map(describe).join(", ") +
        "." +
        instruction,
    );
  }
  return docs[0];
}

export async function linkedSource(conn: Connection, doc: Row) {
  const products = rows(doc.Товары);
  const product = products[0];
  const source = ref(product?.ИсточникПроисхождения_Key);
  if (products.length !== 1 || !source)
    throw new InputError(
      "Источник изделия в ЭДВС " + describe(doc) + " не подтверждён. Проверьте строку изделия.",
    );
  try {
    requireSource(await getRow(conn, SOURCES, source), productSource(doc, product!));
  } catch (error) {
    if (error instanceof ODataError && error.kind === "not_found")
      throw new InvalidEdvsSource("Источник изделия в ЭДВС " + describe(doc) + " не найден в 1С.");
    throw error;
  }
  return source;
}

export const catalogValueHash = (value: unknown) => fingerprintWriteInput(ITEMS, { value });

export async function draftStatus(conn: Connection, entry: JournalEntry) {
  const key = entry.result?.Ref_Key || entry.refKey!;
  let doc: Row;
  try {
    doc = await getRow(conn, EDVS, key);
  } catch (e) {
    if (e instanceof ODataError && e.kind === "not_found")
      return { status: "not_found", note: "ЭДВС по ссылке операции пока не найден в 1С." };
    throw e;
  }
  const fields = { ref: key, number: doc.Number, posted: doc.Posted === true };
  try {
    const visible = unique(
      await existingEdvs(conn, str(doc.Организация_Key), str(doc.ДокументОснование)),
      entry.refKey,
    );
    if (visible?.Ref_Key !== key || doc.DeletionMark)
      throw new InputError("ЭДВС больше не найден среди действующих документов основания.");
    await linkedSource(conn, doc);
    if (entry.edvsCatalog && doc.Ref_Key === entry.refKey) {
      for (const item of new Set(entry.edvsCatalog.map((c) => c.item))) {
        const master = await getRow(conn, ITEMS, item);
        const pending = entry.edvsCatalog.filter(
          (c) => c.item === item && (master.DeletionMark || catalogValueHash(master[c.field]) !== c.hash),
        );
        if (pending.length)
          throw new InputError(
            "Черновик записан. В номенклатуре «" +
              str(master.Description || item) +
              "» не подтверждены поля: " +
              pending.map((c) => c.field).join(", ") +
              ". Продолжите исходную операцию.",
          );
      }
    }
  } catch (error) {
    if (!(error instanceof InputError || (error instanceof ODataError && error.kind === "not_found")))
      throw error;
    return { ...fields, status: "unverifiable", problem: error.message, note: error.message };
  }
  if (entry.state !== "succeeded" || entry.edvsCatalog)
    await conn.client.reconcileOperation(entry.operationId, doc, true);
  return {
    ...fields,
    status: entry.state === "succeeded" ? "succeeded" : "found_reconciled",
    note: "ЭДВС и источник изделия подтверждены чтением из 1С.",
  };
}
