import { BANK_LOOKUP_PATH, OWNER_ACCOUNTS_LIMIT } from "../bank-lookup.js";
import type { Connection } from "../../context.js";
import { ownerFieldOf, ownerFilter, sameOwner } from "../../odata/owner.js";
import { guidValue, sameRef, EMPTY_GUID } from "../../odata/guid.js";
import { and, cmp, odataGuid, odataString, or } from "../../odata/query.js";
import { fetchAll } from "../../odata/pagination.js";
import type { ODataEntity } from "../../types/odata.js";
import { getResource } from "../registry/index.js";
import { activeDocuments } from "../../odata/active-documents.js";
import {
  catalogPick,
  currencyPick,
  contractCandidates,
  counterpartyCandidates,
  organizationCandidates,
  organizationCard,
  type Hit,
  type FieldPick,
} from "./candidates.js";

export const refs: Record<string, string> = {
  responsible: "Catalog_Пользователи",
  organization: "organizations",
  counterparty: "counterparties",
  contract: "contracts",
  bank_account: "bank-accounts",
  cash_desk: "cash-desks",
  counterparty_bank_account: "bank-accounts",
  warehouse: "warehouses",
  department: "departments",
  cash_flow_item: "cash-flow-items",
  cost_article: "cost-items",
  employee: "employees",
  person: "individuals",
  vat_rate: "vat-rates",
  currency: "currencies",
  unit: "units",
  nomenclature: "items",
  owner: "counterparties",
  document: "manual-entries",
  sale: "sales",
};
export const names: Record<string, string> = {
  Организация: "organization",
  Контрагент: "counterparty",
  ДоговорКонтрагента: "contract",
  Касса: "cash_desk",
  cashDesk: "cash_desk",
  СчетОрганизации: "bank_account",
  БанковскийСчет: "bank_account",
  СтруктурнаяЕдиница: "bank_account",
  БанковскийСчетОрганизации: "bank_account",
  СчетКонтрагента: "counterparty_bank_account",
  БанковскийСчетКонтрагента: "counterparty_bank_account",
  Склад: "warehouse",
  Подразделение: "department",
  ПодразделениеОрганизации: "department",
  СтатьяДДС: "cash_flow_item",
  СтатьяДвиженияДенежныхСредств: "cash_flow_item",
  СтатьяЗатрат: "cost_article",
  Сотрудник: "employee",
  СтавкаНДС: "vat_rate",
  ВалютаДокумента: "currency",
  Валюта: "currency",
  ЕдиницаИзмерения: "unit",
  Номенклатура: "nomenclature",
  ВидОперации: "operation",
  НазначениеПлатежа: "purpose",
  КодНазначенияПлатежа: "paymentCode",
  Количество: "quantity",
  Цена: "price",
  Сумма: "amount",
  СуммаНДС: "vatAmount",
  Содержание: "content",
  ФизическоеЛицо: "person",
  buyer: "counterparty",
  supplier: "counterparty",
  bankAccount: "bank_account",
  costArticle: "cost_article",
  vatRate: "vat_rate",
  sample: "sample",
};
export function fieldKey(name: string) {
  const key = name.replace(/_Key$|Ref$/, "");
  return names[key] ?? key;
}
export function textOf(v: unknown): string {
  if (v && typeof v === "object") {
    const r = v as Record<string, unknown>;
    return String(r.guid ?? r.id ?? r.ref ?? r.bin ?? r.name ?? "").trim();
  }
  return String(v ?? "").trim();
}
export const display = (h: Hit) =>
  [
    h.name,
    h.bin
      ? "БИН/ИИН " + h.bin
      : h.number && !h.name.includes(h.number)
        ? "№ " + h.number
        : h.code && !h.name.includes(h.code)
          ? h.code
          : "",
  ]
    .filter(Boolean)
    .join(" · ");
export class Lookups {
  known: Record<string, string> = {};
  candidates: Record<string, Hit[]> = {};
  org?: string;
  party?: string;
  /**
   * Валюта документа (ссылка справочника «Валюты»), когда вызывающий её уже знает: счета в другой валюте
   * не предлагаются. tengeRef — ссылка тенге (пустая валюта счёта в 1С означает национальную).
   * Вызывающий код (общий prepare) выставляет оба поля до подбора банковских счетов.
   */
  currencyRef?: string | undefined;
  tengeRef?: string | undefined;
  /** Последняя выборка rows() была усечена лимитом: выдача неполная, «не найдено» недостоверно. */
  lastTruncated = false;
  /** Адресный кэш в рамках одной подготовки: один и тот же отбор читается из 1С один раз. */
  private rowsCache = new Map<string, Promise<{ rows: ODataEntity[]; truncated: boolean }>>();
  constructor(
    readonly conn: Connection,
    readonly available: ReadonlySet<string>,
    readonly limit: number,
    readonly date: string,
    readonly supplier: boolean,
  ) {}
  remember(key: string, hits: Hit[]) {
    const items = hits.slice(0, this.limit);
    this.candidates[key] = items;
    for (const h of items) if (guidValue(h.guid)) this.known[h.guid] = display(h);
    return items;
  }
  /**
   * Строки набора с жёсткой проверкой области: DeletionMark/IsFolder/Posted — строго по метаданным
   * (неизвестное состояние — не подходит), организация и владелец — точное совпадение ссылки
   * (пустое значение чужой области не засчитывается). Тип составного владельца сверяется, когда
   * известен (ownerType). search — точный поиск по имени/коду/номеру/БИН одной выборкой, а не
   * первые попавшиеся строки. closeDate — отсечь закрытые на дату счета (ДатаЗакрытия).
   */
  async rows(
    set: string,
    options: {
      org?: string | undefined;
      owner?: string | undefined;
      ownerType?: string | undefined;
      id?: string | undefined;
      search?: string | undefined;
      posted?: boolean;
      operation?: unknown;
      closeDate?: string | undefined;
    } = {},
  ) {
    return (await this.rowsFull(set, options)).rows;
  }

  private rowsFull(
    set: string,
    options: {
      org?: string | undefined;
      owner?: string | undefined;
      ownerType?: string | undefined;
      id?: string | undefined;
      search?: string | undefined;
      posted?: boolean;
      operation?: unknown;
      closeDate?: string | undefined;
    } = {},
  ): Promise<{ rows: ODataEntity[]; truncated: boolean }> {
    const key = JSON.stringify({ set, ...options, limit: this.limit });
    const hit = this.rowsCache.get(key);
    if (hit) return hit.then((r) => ((this.lastTruncated ||= r.truncated), r));
    const job = this.readRows(set, options);
    this.rowsCache.set(key, job);
    return job.then((r) => ((this.lastTruncated ||= r.truncated), r));
  }

  private async readRows(
    set: string,
    options: {
      org?: string | undefined;
      owner?: string | undefined;
      ownerType?: string | undefined;
      id?: string | undefined;
      search?: string | undefined;
      posted?: boolean;
      operation?: unknown;
      closeDate?: string | undefined;
    } = {},
  ): Promise<{ rows: ODataEntity[]; truncated: boolean }> {
    const em = (await this.conn.getMetadata()).entities.get(set);
    if (!em) return { rows: [], truncated: false };
    const props = new Set(em.properties.map((p) => p.name));
    const { org, owner, ownerType, id, search, posted, operation, closeDate } = options;
    const guid = guidValue(id);
    const ownerField = ownerFieldOf(em.properties)?.field;
    const expectedType =
      ownerType ?? (owner ? (owner === this.org ? "Catalog_Организации" : "Catalog_Контрагенты") : undefined);
    const searchFields = ["Description", "Code", "Number", "НомерДоговора", "НомерСчета", "БИН", "ИИН"]
      .concat(["ИдентификационныйКодЛичности", "ИдентификационныйНомер"])
      .filter((f, i, all) => props.has(f) && all.indexOf(f) === i);
    const searchText = !guid && search?.trim() ? search.trim() : undefined;
    const filter = and(
      props.has("DeletionMark") ? "DeletionMark eq false" : undefined,
      props.has("IsFolder") ? "IsFolder eq false" : undefined,
      props.has("ЭтоГруппа") ? "ЭтоГруппа eq false" : undefined,
      props.has("ЗапретитьИспользоватьВПроводках") ? "ЗапретитьИспользоватьВПроводках eq false" : undefined,
      posted ? "Posted eq true" : undefined,
      org && props.has("Организация_Key") ? cmp("Организация_Key", "eq", odataGuid(org)) : undefined,
      owner && ownerField ? (await ownerFilter(this.conn, set, owner, expectedType))?.filter : undefined,
      id
        ? guid
          ? cmp("Ref_Key", "eq", odataGuid(guid))
          : cmp(set.startsWith("Document_") ? "Number" : "Code", "eq", odataString(id))
        : undefined,
      searchText ? or(...searchFields.map((f) => cmp(f, "eq", odataString(searchText)))) : undefined,
    );
    // The displayed options are not the search horizon. Filter the bounded owner set
    // for currency and activity before deciding if a single account is safe to default.
    const take =
      closeDate && owner && !id && !searchText
        ? Math.min(OWNER_ACCOUNTS_LIMIT, this.conn.behavior.maxRows)
        : operation
          ? 30
          : Math.max(2, this.limit);
    const select = [...props].filter(
      (k) =>
        [
          "Ref_Key",
          "Number",
          "Date",
          "Description",
          "Code",
          "Posted",
          "DeletionMark",
          "IsFolder",
          "ЭтоГруппа",
          "ЗапретитьИспользоватьВПроводках",
          "Организация_Key",
          "ВидОперации",
          "НомерДоговора",
          "НомерСчета",
          "ДатаЗакрытия",
          "ДатаОткрытия",
          "ВалютаДенежныхСредств_Key",
          "ИдентификационныйКодЛичности",
          "ИдентификационныйНомер",
          "БИН",
          "ИИН",
          ownerField,
          ...(ownerField ? [ownerField + "_Type"] : []),
        ].includes(k) ||
        (posted && (/^СчетУчета.*_Key$/.test(k) || k === "Товары" || k === "Услуги")),
    );
    const { rows, truncated } = await fetchAll(
      this.conn.client,
      set,
      { filter, ...(select.length ? { select } : {}), ...(posted ? { orderby: "Date desc" } : {}) },
      take,
      take,
    );
    const live = set.startsWith("Document_") || props.has("DeletionMark") ? activeDocuments(rows) : rows;
    const orgId = guidValue(org);
    return {
      rows: live.filter(
        (r) =>
          (!props.has("DeletionMark") || r.DeletionMark === false) &&
          (!props.has("IsFolder") || r.IsFolder === false) &&
          (!props.has("ЭтоГруппа") || r.ЭтоГруппа === false) &&
          (!props.has("ЗапретитьИспользоватьВПроводках") || r.ЗапретитьИспользоватьВПроводках === false) &&
          (!posted || r.Posted === true) &&
          (!orgId || !props.has("Организация_Key") || guidValue(r.Организация_Key) === orgId) &&
          (!operation || r.ВидОперации === operation) &&
          (!owner ||
            !ownerField ||
            (sameOwner(r[ownerField], owner) &&
              (!expectedType ||
                !ownerFieldOf(em.properties) ||
                ownerFieldOf(em.properties)?.kind !== "composite" ||
                typeof r[ownerField + "_Type"] !== "string" ||
                String(r[ownerField + "_Type"])
                  .split(".")
                  .at(-1) === expectedType))) &&
          (!id || (guid ? guidValue(r.Ref_Key) === guid : (r.Number ?? r.Code) === id)) &&
          (!closeDate ||
            !props.has("ДатаОткрытия") ||
            !r.ДатаОткрытия ||
            String(r.ДатаОткрытия).slice(0, 10) <= closeDate) &&
          (!closeDate ||
            !props.has("ДатаЗакрытия") ||
            !r.ДатаЗакрытия ||
            String(r.ДатаЗакрытия).startsWith("0001") ||
            String(r.ДатаЗакрытия).slice(0, 10) > closeDate),
      ),
      truncated,
    };
  }

  /** Счёт подходит под валюту документа: пустая валюта счёта — тенге. Без метаданных поля — без проверки. */
  private bankCurrencyOk(r: ODataEntity): boolean {
    const cur = guidValue(this.currencyRef);
    if (!cur) return true;
    const field = "ВалютаДенежныхСредств_Key";
    if (!(field in r)) return true;
    const acc = guidValue(r[field]);
    if (!acc || acc === EMPTY_GUID) {
      const tenge = guidValue(this.tengeRef);
      return !!tenge && sameRef(cur, tenge);
    }
    return sameRef(acc, cur);
  }
  hit(r: Record<string, unknown>): Hit {
    const number = textOf(r.НомерДоговора ?? r.НомерСчета ?? r.Number),
      bin = textOf(r.ИдентификационныйКодЛичности ?? r.ИдентификационныйНомер),
      code = textOf(r.Code);
    return {
      guid: textOf(r.Ref_Key),
      name:
        textOf(r.Description) ||
        [number ? "№ " + number : code, textOf(r.Date).slice(0, 10)].filter(Boolean).join(" от ") ||
        "Без названия",
      score: 1,
      ...(number ? { number } : {}),
      ...(bin ? { bin } : {}),
      ...(code ? { code } : {}),
    };
  }
  async pick(
    field: string,
    raw: unknown,
    ref = refs[field],
    path = field,
    batch?: FieldPick,
    verifyPayee = false,
  ): Promise<FieldPick> {
    const q = textOf(raw);
    const set =
      getResource(ref?.split("/").at(-1) ?? "")?.onecNames.find((s) => this.available.has(s)) ?? ref;
    const isCash = field === "cash_desk";
    const scoped =
      isCash || field === "bank_account" || field === "counterparty_bank_account" || field === "contract";
    const owner =
      isCash || field === "bank_account"
        ? this.org
        : field === "counterparty_bank_account" || field === "contract"
          ? this.party
          : undefined;
    const ownerType =
      isCash || field === "bank_account"
        ? "Catalog_Организации"
        : field === "counterparty_bank_account" || field === "contract"
          ? "Catalog_Контрагенты"
          : undefined;
    const isBank = field === "bank_account" || field === "counterparty_bank_account";
    let requiredOwnerType: string | undefined;
    if (isCash || isBank) {
      const published = (await this.conn.getMetadata()).entities.get(set ?? "");
      const props = new Set(published?.properties.map((p) => p.name));
      const ownerField = ownerFieldOf(published?.properties ?? []);
      if (isBank && ownerField?.kind === "composite") requiredOwnerType = ownerField.field + "_Type";
      if (isBank && (!ownerField || (requiredOwnerType && !props.has(requiredOwnerType)))) {
        return {
          status: q ? "not_found" : "missing",
          candidates: this.remember(path, []),
          candidatesComplete: false,
          note: "Не удалось подтвердить тип владельца счёта в этой базе. Уточните реквизиты.",
        };
      }
      if (
        (isCash || verifyPayee) &&
        (!this.org ||
          !owner ||
          !ownerField ||
          !props.has("DeletionMark") ||
          (ownerField.kind === "composite" && !props.has(ownerField.field + "_Type")) ||
          !props.has("ВалютаДенежныхСредств_Key") ||
          !this.currencyRef)
      )
        return {
          status: "missing",
          candidates: this.remember(path, []),
          note: verifyPayee
            ? "Не удалось подтвердить владельца и валюту банковского счёта поставщика."
            : "Для выбора кассы укажите организацию и валюту. Нужны опубликованные владелец и валюта кассы.",
        };
    }
    let pick: FieldPick = { status: q ? "not_found" : "missing", candidates: [] };
    if (batch) pick = { ...batch };
    else if (field === "organization" && set && this.available.has(set)) {
      pick = await organizationCandidates(this.conn, q);
      if (pick.guid && pick.status === "found") this.org = pick.guid;
    } else if (set && this.available.has(set)) {
      if (field === "contract" && this.party && this.org) {
        pick = await contractCandidates(this.conn, {
          counterparty: this.party,
          organization: this.org,
          kind: this.supplier ? "СПоставщиком" : "СПокупателем",
          text: q,
          date: this.date,
          currency: this.currencyRef,
          strict: true,
          limit: this.limit,
        });
      } else if (q && field === "currency" && set === "Catalog_Валюты") {
        pick = await currencyPick(this.conn, { text: q });
      } else if (q && field === "counterparty") pick = await counterpartyCandidates(this.conn, q, this.limit);
      else if (
        q &&
        !owner &&
        !["contract", "bank_account", "counterparty_bank_account"].includes(field) &&
        set.startsWith("Catalog_")
      )
        // Организация известна — отбор по ней (только когда поле «Организация_Key» опубликовано в базе).
        pick = await catalogPick(this.conn, set, q, this.limit, this.org ? { org: this.org } : undefined);
      else if (!scoped || owner) {
        // План счетов без явного ввода не листаем: случайные счета — не варианты (только missing).
        // Точный ввод (GUID/код/номер) идёт дальше и проверяется строкой ниже, как редкий вариант.
        if (!q && set?.startsWith("ChartOfAccounts_"))
          return { status: "missing", candidates: this.remember(path, []) };
        // Без области отбора (договор/счёт без владельца и организации) произвольных записей нет:
        // только missing/not_found с пустыми вариантами.
        const guid = guidValue(q);
        const { rows, truncated } = q
          ? guid
            ? await this.rowsFull(set, {
                owner,
                ownerType,
                org: this.org,
                id: guid,
                closeDate: isBank ? this.date : undefined,
              })
            : await this.rowsFull(set, {
                owner,
                ownerType,
                org: this.org,
                search: q,
                closeDate: isBank ? this.date : undefined,
              })
          : await this.rowsFull(set, {
              owner,
              ownerType,
              org: this.org,
              closeDate: isBank ? this.date : undefined,
            });
        const hits = rows
          .filter((r) =>
            isCash
              ? sameRef(r.ВалютаДенежныхСредств_Key, this.currencyRef)
              : !isBank ||
                (this.bankCurrencyOk(r) &&
                  (!verifyPayee || Object.hasOwn(r, "ВалютаДенежныхСредств_Key")) &&
                  (!requiredOwnerType ||
                    String(r[requiredOwnerType] ?? "").replace(/^StandardODATA\./, "") === ownerType)),
          )
          .map((r) => this.hit(r))
          .filter((h) => h.guid && h.guid !== EMPTY_GUID);
        // Точное совпадение по имени, GUID, номеру, коду или БИН — единственное подставляется.
        const match = q
          ? hits.filter((h) =>
              [h.name, h.guid, h.number, h.code, h.bin].some((v) => v?.toLowerCase() === q.toLowerCase()),
            )
          : isBank || (isCash && !truncated)
            ? hits
            : [];
        // Усечённая выдача без точного совпадения — недостоверное «не найдено»: выбор/уточнение,
        // а не создание дубля.
        const uncertain = Boolean(truncated && ((q && !match.length) || isBank));
        pick = {
          status:
            match.length === 1 && !uncertain
              ? "found"
              : q && !match.length && !uncertain
                ? "not_found"
                : hits.length || uncertain
                  ? "choose"
                  : "missing",
          ...(match.length === 1 && !uncertain ? { guid: match[0]!.guid, name: match[0]!.name } : {}),
          ...(uncertain
            ? { note: "Проверка по справочнику неполная — сверьте значение в 1С, новое не заводите." }
            : {}),
          candidates: q ? match : hits,
        };
        if (isBank) {
          const count = pick.candidates.length;
          const shown = Math.min(count, this.limit);
          pick.candidatesComplete = !truncated && shown === count;
          if (!truncated) pick.candidateCount = count;
          if (!pick.candidatesComplete) {
            const scope = field === "bank_account" ? "organization" : "counterparty";
            pick.note =
              (truncated
                ? "Выборка банковских счетов неполная."
                : "Показано " + shown + " из " + count + " подходящих банковских счетов.") +
              " Не выбирайте первый. Для точного поиска GET " +
              BANK_LOOKUP_PATH +
              " с code (строка с ведущими нулями) или полным iban, " +
              scope +
              " и currency по ссылкам, date — дата операции.";
          }
        }
      }
    }
    if (field === "counterparty" && pick.guid && pick.status === "found") this.party = pick.guid;
    if (pick.guid && pick.name && !pick.candidates.some((h) => h.guid === pick.guid)) {
      const row =
        !batch && set && this.available.has(set)
          ? (
              await this.rowsFull(set, {
                owner,
                ownerType,
                org: this.org,
                id: pick.guid,
                closeDate: isBank ? this.date : undefined,
              })
            ).rows[0]
          : undefined;
      const unsuitable = Boolean(
        row &&
        (isCash
          ? !sameRef(row.ВалютаДенежныхСредств_Key, this.currencyRef)
          : isBank && !this.bankCurrencyOk(row)),
      );
      if ((!batch && set && this.available.has(set) && !row) || unsuitable) {
        if (field === "organization") delete this.org;
        if (field === "counterparty") delete this.party;
        return { status: "not_found", candidates: this.remember(path, []) };
      }
      pick.candidates = [
        row ? this.hit(row) : { guid: pick.guid, name: pick.name, score: 1 },
        ...pick.candidates,
      ];
    }
    pick.candidates = this.remember(path, pick.candidates);
    return pick;
  }
  async organization() {
    if (!this.org) return null;
    const hit = this.candidates.organization?.find((h) => h.guid === this.org);
    const card = await organizationCard(this.conn, this.org, this.date);
    return {
      guid: this.org,
      name: hit?.name ?? this.known[this.org],
      bin: hit?.bin,
      vatPayer: card.vatPayer,
    };
  }
}
