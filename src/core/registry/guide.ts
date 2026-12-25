import { CATALOG_FILTERS, CATALOG_SORTS, DOCUMENT_FILTERS, DOCUMENT_SORTS, PAGE_FILTERS } from "./common.js";
import type { FilterSpec, SortSpec } from "./types.js";

/**
 * Как отбирать, сортировать и брать последние N — описание параметра `query` инструмента onec.request. Собрано из тех
 * же фильтров, по которым работает чтение: второго списка, который мог бы разойтись с коннектором, нет.
 */
const PAGE = new Set(PAGE_FILTERS.map((f) => f.name));
/** Устаревшее продолжение: понимается, но не предлагается. */
const HIDDEN = new Set(["offset"]);

const line = (filters: readonly FilterSpec[]) =>
  filters
    .filter((f) => !HIDDEN.has(f.name))
    .map(
      (f) =>
        `${f.name} — ${f.description}${f.default && !f.description.includes("по умолчанию") ? ` (по умолчанию ${f.default})` : ""}`,
    )
    .join("; ");
const own = (filters: readonly FilterSpec[]) => line(filters.filter((f) => !PAGE.has(f.name)));
const sorts = (specs: readonly SortSpec[]) => specs.map((s) => s.name).join(", ");

export function listGuide(): string {
  return [
    "Отбор и сортировку делает 1С: передай условия сразу, не читай всё подряд.",
    `Любой список: ${line(PAGE_FILTERS)}.`,
    `Документы: ${own(DOCUMENT_FILTERS)}. sort: ${sorts(DOCUMENT_SORTS)}.`,
    'Вид документа известен — читай его раздел, это один запрос. Неизвестен — /v1/documents с отбором ищет по всем видам: {"amount":150000}, {"text":"гостиница|отель"}, {"counterparty":"<БИН>","from":"2026-12-01"}; строки — "expand":"tables". Несколько значений number, amount, counterparty, text — через «|» одним запросом, не в цикле.',
    `Справочники: ${own(CATALOG_FILTERS)}. sort: ${sorts(CATALOG_SORTS)}.`,
    "Ссылку в отборе можно задать id, кодом или названием, если такая карточка одна.",
    'Последние N документов: {"sort":"-date","limit":N}; самые крупные: {"sort":"-amount","limit":N}.',
    "У ресурса бывают и свои отборы (item — номенклатура в строках, warehouse, operationKind, incomingNumber, purpose…) — onec.schema.",
  ].join("\n");
}

/** Объекты вне справочника API: как прочитать по имени 1С. */
export const OBJECT_PATHS =
  "Объект 1С, которого нет в списке группы, читается по имени: /v1/documents/Document_…, /v1/catalogs/Catalog_…, /v1/registers/information/InformationRegister_….";
