import type { Connection } from "../../context.js";
import { ownerFieldOf, ownerFilter, sameOwner } from "../../odata/owner.js";
import { guidValue, EMPTY_GUID } from "../../odata/guid.js";
import { and, cmp, odataGuid, odataString } from "../../odata/query.js";
import { fetchAll } from "../../odata/pagination.js";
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
  async rows(
    set: string,
    options: {
      org?: string | undefined;
      owner?: string | undefined;
      id?: string | undefined;
      posted?: boolean;
      operation?: unknown;
    } = {},
  ) {
    const em = (await this.conn.getMetadata()).entities.get(set);
    if (!em) return [];
    const props = new Set(em.properties.map((p) => p.name));
    const { org, owner, id, posted, operation } = options;
    const guid = guidValue(id);
    const ownerField = ownerFieldOf(em.properties)?.field;
    const filter = and(
      props.has("DeletionMark") ? "DeletionMark eq false" : undefined,
      props.has("IsFolder") ? "IsFolder eq false" : undefined,
      posted ? "Posted eq true" : undefined,
      org && props.has("Организация_Key") ? cmp("Организация_Key", "eq", odataGuid(org)) : undefined,
      owner && ownerField
        ? (
            await ownerFilter(
              this.conn,
              set,
              owner,
              owner === this.org ? "Catalog_Организации" : "Catalog_Контрагенты",
            )
          )?.filter
        : undefined,
      id
        ? guid
          ? cmp("Ref_Key", "eq", odataGuid(guid))
          : cmp(set.startsWith("Document_") ? "Number" : "Code", "eq", odataString(id))
        : undefined,
    );
    const take = operation ? 30 : Math.max(2, this.limit);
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
          "Организация_Key",
          "ВидОперации",
          "НомерДоговора",
          "НомерСчета",
          "ДатаЗакрытия",
          "ИдентификационныйКодЛичности",
          "ИдентификационныйНомер",
          ownerField,
        ].includes(k) ||
        (posted && (/^СчетУчета.*_Key$/.test(k) || k === "Товары" || k === "Услуги")),
    );
    const { rows } = await fetchAll(
      this.conn.client,
      set,
      { filter, ...(select.length ? { select } : {}), ...(posted ? { orderby: "Date desc" } : {}) },
      take,
      take,
    );
    const candidates =
      set.startsWith("Document_") || props.has("DeletionMark") ? activeDocuments(rows) : rows;
    return candidates.filter(
      (r) =>
        r.DeletionMark !== true &&
        r.IsFolder !== true &&
        (!posted || r.Posted === true) &&
        (!org || !r.Организация_Key || r.Организация_Key === org) &&
        (!operation || r.ВидОперации === operation) &&
        (!owner || !ownerField || sameOwner(r[ownerField], owner)) &&
        (!id || (guid ? guidValue(r.Ref_Key) === guid : (r.Number ?? r.Code) === id)),
    );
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
  ): Promise<FieldPick> {
    const q = textOf(raw);
    const set =
      getResource(ref?.split("/").at(-1) ?? "")?.onecNames.find((s) => this.available.has(s)) ?? ref;
    const owner =
      field === "bank_account"
        ? this.org
        : field === "counterparty_bank_account" || field === "contract"
          ? this.party
          : undefined;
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
        pick = await catalogPick(this.conn, set, q, this.limit);
      else if (!["contract", "counterparty_bank_account", "bank_account"].includes(field) || owner) {
        const rows = await this.rows(set, {
          owner,
          org: this.org,
          id: guidValue(q) || (set.startsWith("Document_") && q) || undefined,
        });
        const hits = rows
          .filter(
            (r) =>
              !r.ДатаЗакрытия ||
              String(r.ДатаЗакрытия).startsWith("0001") ||
              String(r.ДатаЗакрытия).slice(0, 10) > this.date,
          )
          .map((r) => this.hit(r))
          .filter((h) => h.guid && h.guid !== EMPTY_GUID);
        const match = q
          ? hits.filter((h) =>
              [h.name, h.guid, h.number, h.code, h.bin].some((v) => v?.toLowerCase() === q.toLowerCase()),
            )
          : field === "bank_account"
            ? hits
            : [];
        pick = {
          status:
            match.length === 1
              ? "found"
              : q && !match.length
                ? "not_found"
                : hits.length
                  ? "choose"
                  : "missing",
          ...(match.length === 1 ? { guid: match[0]!.guid, name: match[0]!.name } : {}),
          candidates: hits,
        };
      }
    }
    if (field === "counterparty" && pick.guid && pick.status === "found") this.party = pick.guid;
    if (pick.guid && pick.name && !pick.candidates.some((h) => h.guid === pick.guid)) {
      const row =
        !batch && set && this.available.has(set) ? (await this.rows(set, { id: pick.guid }))[0] : undefined;
      if (!batch && set && this.available.has(set) && !row) {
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
