import { sameRef } from "../odata/guid.js";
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
    Object.keys(wanted).some((k) => k !== "Description" && !sameRef(str(source[k]), str(wanted[k])))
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
    const own = docs.find((doc) => ownRef && sameRef(doc.Ref_Key, ownRef) && doc.Posted === false);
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

type CatalogCheck = NonNullable<JournalEntry["edvsCatalog"]>[number];

export async function inspectCatalog<T extends CatalogCheck>(conn: Connection, checks: T[]) {
  const observations = [];
  for (const item of new Set(checks.map((c) => c.item))) {
    let master: Row | undefined;
    try {
      master = await getRow(conn, ITEMS, item);
    } catch (error) {
      if (error instanceof ODataError && error.kind === "not_found") master = { DeletionMark: true };
      // Если чтение не удалось, подтверждения изменения тоже нет.
    }
    for (const c of checks.filter((c) => sameRef(c.item, item)))
      observations.push({
        check: c,
        name: str(master?.Description || item),
        current: master?.[c.field],
        state: !master
          ? "unknown"
          : !master.DeletionMark && catalogValueHash(master[c.field]) === c.hash
            ? "confirmed"
            : "missing",
      } as const);
  }
  return observations;
}

function catalogWarning(
  observations: Awaited<ReturnType<typeof inspectCatalog>>,
  operationId: string,
  posted: boolean,
) {
  const pending = observations.filter((r) => r.state !== "confirmed");
  if (!pending.length) return "";
  return (
    "В справочнике номенклатуры не подтверждены поля: " +
    pending.map((r) => r.name + " · " + r.check.field).join(", ") +
    (posted ? ". Сверьте эти поля в 1С и проверьте операцию " : ". Продолжите исходную операцию ") +
    operationId +
    "."
  );
}

export async function existingCatalogWarning(conn: Connection, doc: Row) {
  const entries = await conn.client.edvsCatalogFor(str(doc.Ref_Key));
  const warnings = [];
  for (const e of entries) {
    const warning = catalogWarning(
      await inspectCatalog(conn, e.edvsCatalog!),
      e.operationId,
      doc.Posted === true,
    );
    if (warning) warnings.push(warning);
  }
  return warnings.join(" ");
}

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
    if (!sameRef(visible?.Ref_Key, key) || doc.DeletionMark)
      throw new InputError("ЭДВС больше не найден среди действующих документов основания.");
    await linkedSource(conn, doc);
    if (entry.edvsCatalog && sameRef(doc.Ref_Key, entry.refKey)) {
      const warning = catalogWarning(
        await inspectCatalog(conn, entry.edvsCatalog),
        entry.operationId,
        doc.Posted === true,
      );
      if (warning) throw new InputError(warning);
    }
  } catch (error) {
    if (!(error instanceof InputError || (error instanceof ODataError && error.kind === "not_found")))
      throw error;
    return {
      ...fields,
      status: "unverifiable",
      outcome: "incomplete",
      incomplete: true,
      savedRef: key,
      problem: error.message,
      note: error.message,
    };
  }
  if (entry.state !== "succeeded" || entry.edvsCatalog)
    await conn.client.reconcileOperation(entry.operationId, doc, true);
  return {
    ...fields,
    status: entry.state === "succeeded" ? "succeeded" : "found_reconciled",
    note: "ЭДВС и источник изделия подтверждены чтением из 1С.",
  };
}
