import { sameRef } from "../odata/guid.js";
import type { Connection } from "../context.js";
import { InputError } from "../errors.js";
import { recorderFilter } from "../odata/accounting.js";
import { kzNow } from "../odata/kz-time.js";
import { fetchAll } from "../odata/pagination.js";
import {
  and,
  buildQuery,
  cmp,
  contains,
  or,
  odataGuid,
  odataString,
  withTextFilter,
  type QueryOptions,
} from "../odata/query.js";
import type { ODataEntity as Row, MetadataMap } from "../types/odata.js";
import { supplierParty } from "./esf-fill.js";
import {
  buildEdvs,
  LotSelectionError,
  type Snapshot,
  EDVS,
  ESF,
  ITEMS,
  KIT,
  SOURCES,
  VS,
  ref,
  rows,
  str,
  validateKit,
  componentKey,
  type Plan,
  type OriginChoice,
} from "./edvs-plan.js";

import { goodsAnswer, replacementName, resolveEdvsFields, validTn } from "./edvs-answers.js";
import { catalogForDocument, catalogScope, validateEditedPlan, version } from "./edvs-edit.js";
import { existingCatalogWarning, linkedSource } from "./edvs-source.js";

const WH = "Catalog_ВиртуальныеСклады";
const COUNTRIES = "Catalog_КлассификаторСтранМира";
const linked = (field: string, key: string) => cmp(field, "eq", odataGuid(key));
const composite = (field: string, set: string, key: string) =>
  cmp(field, "eq", "cast(" + odataGuid(key) + ", " + odataString(set) + ")");

export function getRow(conn: Connection, set: string, key: string): Promise<Row> {
  return conn.client.getEntity(set + "(" + odataGuid(key) + ")" + buildQuery({}));
}

export async function collection(conn: Connection, set: string, opts: QueryOptions) {
  const page = await fetchAll(conn.client, set, opts, 150, 50001);
  if (page.truncated) throw new InputError("Получена только часть строк 1С. Уточните отбор для ЭДВС.");
  return page.rows;
}

export async function existingEdvs(conn: Connection, org: string, basis: string, includeDeleted = false) {
  const result = await collection(conn, EDVS, {
    filter: composite("ДокументОснование", KIT, basis),
    select: [
      "Ref_Key",
      "Number",
      "Date",
      "Posted",
      "DeletionMark",
      "DataVersion",
      "ДокументОснование",
      "ДокументОснование_Type",
      "Организация_Key",
    ],
  });
  const live = result.filter((d) => !d.DeletionMark);
  if (live.length === 1 && !sameRef(live[0]!.Организация_Key, org))
    throw new InputError(
      "По этому основанию в 1С есть ЭДВС другой организации. Проверьте документы: " +
        live.map((d) => "№ " + str(d.Number) + " от " + str(d.Date)).join(", ") +
        ".",
    );
  return includeDeleted ? result : live;
}

async function byRefs(
  conn: Connection,
  set: string,
  keys: Iterable<unknown>,
  select?: string[],
  filter?: string,
) {
  const ids = [...new Set(Array.from(keys, ref).filter(Boolean))];
  const result: Record<string, Row> = {};
  // Короткие фильтры укладываются в длину URL прокси 1С. Коллекции читаются страницами.
  for (let i = 0; i < ids.length; i += 24) {
    const batch = await collection(conn, set, {
      filter: and(or(...ids.slice(i, i + 24).map((id) => linked("Ref_Key", id))), filter),
      select,
    });
    for (const row of batch) if (row.Ref_Key) result[ref(row.Ref_Key)] = row;
  }
  return result;
}

function target(meta: MetadataMap, set: string, field: string, fallback: string) {
  const nav = meta.entities.get(set)?.navigations?.find((n) => n.name === field);
  return nav?.toType.replace(/^StandardODATA\./, "") ?? fallback;
}

function labels(master: Record<string, Row>, fields: string[]) {
  return Object.fromEntries(
    Object.entries(master).map(([id, r]) => [id, str(fields.map((f) => r[f]).find((v) => str(v)))]),
  );
}

// Реквизиты периодического регистра относятся к последнему срезу на дату документа.
async function readClassifiers(
  conn: Connection,
  meta: MetadataMap,
  items: Record<string, Row>,
  date: string,
  suggestions = false,
) {
  const register = meta.entities.get("InformationRegister_СведенияОНоменклатуреГСВС");
  const itemField = register?.properties.find((p) =>
    ["Номенклатура_Key", "Номенклатура"].includes(p.name),
  )?.name;
  if (!register || !itemField) return;
  const periodic = register.properties.some((p) => p.name === "Period");
  const ids = Object.keys(items).filter(
    (k) => periodic || !ref(items[k]!.ГСВС_Key) || !str(items[k]!.GTIN) || !str(items[k]!.КодТНВЭД),
  );
  for (let i = 0; i < ids.length; i += 24) {
    const batch = ids.slice(i, i + 24);
    const records = await collection(conn, register.entitySet, {
      filter: and(
        or(
          ...batch.map((k) =>
            itemField.endsWith("_Key") ? linked(itemField, k) : composite(itemField, ITEMS, k),
          ),
        ),
        periodic ? cmp("Period", "le", "datetime'" + date + "'") : undefined,
      ),
    });
    for (const key of batch) {
      const card = items[key]!;
      const effective = records.filter(
        (r) => sameRef(r[itemField], key) && r.Active !== false && (!r.Period || str(r.Period) <= date),
      );
      const latest = effective.reduce(
        (period, row) => (str(row.Period) > period ? str(row.Period) : period),
        "",
      );
      for (const field of ["ГСВС_Key", "КодТНВЭД", "GTIN"]) {
        if (!periodic && ref(card[field])) continue;
        const values = new Set(
          effective
            .filter((r) => str(r.Period) === latest && Object.hasOwn(r, field))
            .map((r) => (field === "ГСВС_Key" ? ref(r[field]) : str(r[field]))),
        );
        if (values.size > 1 && suggestions) {
          card[field] = "";
          continue;
        }
        if (values.size > 1)
          throw new InputError(
            "Неоднозначное значение " + field + " на дату ЭДВС для «" + str(card.Description) + "».",
          );
        if (values.size) card[field] = [...values][0];
      }
    }
  }
}

async function similarProducts(
  conn: Connection,
  meta: MetadataMap,
  product: Row,
  date: string,
  answers: Request["answers"],
) {
  const parent = ref(product.Parent_Key);
  const needTn = !str(product.КодТНВЭД) && !validTn(str(answers?.["edvs_tn_" + product.Ref_Key]));
  const needGoods = !ref(product.ГСВС_Key) && !str(answers?.["edvs_goods_" + product.Ref_Key]);
  if (!parent || (!needTn && !needGoods)) return [];

  const found: Row[] = [],
    visited = new Set<string>();
  const codes = new Set<string>(),
    goods = new Set<string>();
  const enough = (n: number) => (!needTn || codes.size >= n) && (!needGoods || goods.size >= n);
  const group = linked("Parent_Key", parent);
  const word = str(product.Description).match(/[\p{L}\p{N}]{3,}/u)?.[0];
  const filters = word ? [and(group, "substringof(" + odataString(word) + ",Description)"), group] : [group];
  for (const filter of filters) {
    for (let skip = 0; ; skip += 40) {
      const page = (
        await conn.client.getCollection(ITEMS + buildQuery({ filter, orderby: "Ref_Key asc", skip, top: 40 }))
      ).value;
      const peers: Record<string, Row> = {};
      for (const row of page) {
        const key = ref(row.Ref_Key);
        if (
          !key ||
          sameRef(key, product.Ref_Key) ||
          visited.has(key) ||
          row.DeletionMark ||
          row.IsFolder ||
          !sameRef(row.Parent_Key, parent)
        )
          continue;
        visited.add(key);
        peers[key] = { ...row };
      }
      await readClassifiers(conn, meta, peers, date, true);
      for (const peer of Object.values(peers)) {
        const tn = str(peer.КодТНВЭД),
          gs = ref(peer.ГСВС_Key);
        const newTn = needTn && validTn(tn) && !codes.has(tn) && codes.size < 5;
        const newGoods = needGoods && gs && !goods.has(gs) && goods.size < 5;
        if (!newTn && !newGoods) continue;
        if (newTn) codes.add(tn);
        if (newGoods) goods.add(gs);
        found.push(peer);
      }
      if (page.length < 40 || enough(5)) break;
    }
    if (enough(1)) break;
  }
  return found;
}

async function warehouseOptions(conn: Connection, org: string) {
  const meta = (await conn.getMetadata()).entities.get(WH);
  if (!meta) return [];
  const fields = new Set(meta.properties.map((p) => p.name));
  const simple = ["Организация_Key", "Владелец_Key", "Owner_Key"].find((f) => fields.has(f));
  const polymorphic = ["Организация", "Владелец", "Owner"].find((f) => fields.has(f + "_Type"));
  const owner = simple
    ? linked(simple, org)
    : polymorphic
      ? composite(polymorphic, "Catalog_Организации", org)
      : undefined;
  return collection(conn, WH, { filter: and("DeletionMark eq false", owner) });
}

const senderFields = [
  "СкладОтправитель_Key",
  "СкладОтправительНаименование",
  "СкладОтправительИдентификатор",
  "ОтправительНаименование",
  "ОтправительИдентификатор",
  "ОтправительАдрес",
];

// Запрашиваем страницы в обратном порядке. После последней партии каждого товара и образца изделия
// более ранние документы на выбор уже не влияют.
async function historyOf(conn: Connection, filter: string, kit: Row) {
  const need = rows(kit.Комплектующие);
  const sources = new Set<string>(),
    units = new Set<string>();
  let product = false;
  const history: Row[] = [];
  for (let skip = 0; ; skip += 40) {
    const page = await conn.client.getCollection(
      EDVS +
        buildQuery({
          filter,
          orderby: "Date desc,Ref_Key desc",
          top: 40,
          skip,
          select: ["Ref_Key", "Date", "Товары", "ИсходныеТовары", ...senderFields],
        }),
    );
    for (const header of page.value) {
      const h =
        Array.isArray(header.Товары) && Array.isArray(header.ИсходныеТовары)
          ? header
          : await getRow(conn, EDVS, str(header.Ref_Key));
      history.push(h);
      product ||= rows(h.Товары).some((r) => sameRef(r.Товар, kit.Номенклатура_Key));
      for (const r of rows(h.ИсходныеТовары)) {
        if (ref(r.ИсточникПроисхождения_Key)) sources.add(ref(r.Товар));
        units.add(componentKey(r.Товар, r.ЕдиницаИзмерения_Key));
      }
    }
    if (
      page.value.length < 40 ||
      (product &&
        need.every(
          (r) =>
            sources.has(ref(r.Номенклатура_Key)) &&
            units.has(componentKey(r.Номенклатура_Key, r.ЕдиницаИзмерения_Key)),
        ))
    )
      break;
  }
  return history;
}

async function readBalances(conn: Connection, org: string, wh: string, itemKeys: string[], date: string) {
  const condition = and(linked("Организация_Key", org), linked("Склад_Key", wh));
  const balances: Row[] = [];
  const ids = [...new Set(itemKeys)];
  for (let i = 0; i < ids.length; i += 16) {
    const items = or(...ids.slice(i, i + 16).map((id) => composite("Номенклатура", ITEMS, id)));
    const path =
      VS + "/Balance(Period=datetime'" + date + "',Condition=" + odataString(and(condition, items)) + ")";
    balances.push(...(await collection(conn, path, {})));
  }
  return balances.filter(
    (b) => sameRef(b.Организация_Key, org) && sameRef(b.Склад_Key, wh) && ids.includes(str(b.Номенклатура)),
  );
}

// Доступно только количество, которое есть у той же партии и на дату ЭДВС, и сейчас.
// Сохраняем сведения о партиях с нулевым доступным остатком для проверки беспартийного учёта.
async function availableBalances(
  conn: Connection,
  org: string,
  wh: string,
  ids: string[],
  date: string,
): Promise<Row[]> {
  // Дата документа взята из плана, а остатки должны учитывать расход после предпросмотра.
  const now = kzNow(new Date()).dateTime;
  const atDate = readBalances(conn, org, wh, ids, date);
  const [dated, current] = await Promise.all([
    atDate,
    date === now ? atDate : readBalances(conn, org, wh, ids, now),
  ]);
  const byLot = (balances: Row[]) => {
    const result = new Map<string, Row>();
    for (const row of balances) {
      const key = JSON.stringify([
        row.Номенклатура,
        row.ЕдиницаИзмерения_Key,
        ref(row.ИсточникПроисхождения_Key),
        ref(row.ДокументПартии),
        row.ДокументПартии_Type,
      ]);
      const amount = Number(row.КоличествоBalance);
      const previous = Number(result.get(key)?.КоличествоBalance ?? 0);
      result.set(key, {
        ...row,
        КоличествоBalance: str(row.КоличествоBalance) && Number.isFinite(amount) ? previous + amount : NaN,
      });
    }
    return result;
  };
  const before = byLot(dated),
    live = byLot(current);
  return [...new Map([...before, ...live])].map(([key, row]) => {
    const onDate = Number(before.get(key)?.КоличествоBalance ?? 0);
    const now = Number(live.get(key)?.КоличествоBalance ?? 0);
    return { ...row, onDate, now, КоличествоBalance: Math.min(onDate, now) };
  });
}

export interface Request {
  basisRef: string;
  organizationRef: string;
  date: string;
  warehouseRef?: string;
  warehouse?: string;
  lotChoices?: Record<string, string>;
  answers?: Record<string, string>;
  proposedPlan?: Plan;
}
export type Preparation =
  | { status: "ready"; plan: Plan; changes?: string[] }
  | { status: "origin"; choices: OriginChoice[] }
  | { status: "existing"; documents: Row[] }
  | { status: "warehouse"; warehouses: { ref: string; name: string }[] }
  | { status: "review"; message: string; choices?: OriginChoice[]; currentPlan?: Plan };

export async function prepareKitting(
  conn: Connection,
  req: Request,
  check?: { ownDraft?: string; approved?: Plan },
): Promise<Preparation> {
  const { basisRef, organizationRef: org, date } = req;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(date) || !Number.isFinite(Date.parse(date + "Z")))
    throw new InputError("Укажите дату и время ЭДВС.");
  const [kit, existing] = await Promise.all([getRow(conn, KIT, basisRef), existingEdvs(conn, org, basisRef)]);
  if (existing.some((doc) => !sameRef(doc.Ref_Key, check?.ownDraft) || doc.Posted)) {
    if (check) return { status: "existing", documents: existing };
    const documents = await Promise.all(
      existing.map(async (header) => {
        const doc = await getRow(conn, EDVS, str(header.Ref_Key));
        const warnings: string[] = [];
        let productSourceRef: string | undefined;
        try {
          productSourceRef = await linkedSource(conn, doc);
        } catch (error) {
          if (!(error instanceof InputError)) throw error;
          warnings.push(
            error.message + " Исправьте источник в этом ЭДВС в 1С или продолжите исходную операцию.",
          );
        }
        const catalog = await existingCatalogWarning(conn, doc);
        if (catalog) warnings.push(catalog);
        return {
          ...header,
          Posted: doc.Posted,
          ...(productSourceRef ? { productSourceRef } : {}),
          ...(warnings.length ? { incomplete: true, warning: warnings.join(" ") } : {}),
        };
      }),
    );
    return { status: "existing", documents };
  }
  try {
    validateKit(kit, org);
  } catch (e) {
    if (e instanceof InputError) return { status: "review", message: e.message };
    throw e;
  }
  if (str(kit.Date) > date) return { status: "review", message: "Дата ЭДВС раньше даты комплектации." };
  const filter = and(
    linked("Организация_Key", org),
    "Posted eq true",
    "DeletionMark eq false",
    "ТипФормы eq 'Детализация'",
    "ВидДетализации eq 'Комплектация'",
    cmp("Date", "lt", "datetime'" + date + "'"),
  );
  let wh = req.warehouseRef;
  if (!wh && req.warehouse) {
    const options = await warehouseOptions(conn, org);
    if (!options.length)
      return {
        status: "review",
        message:
          "Не удалось проверить указанный склад. Проверьте виртуальные склады организации и публикацию справочника в 1С.",
      };
    const matches = options.filter(
      (w) =>
        str(w.Description).toLowerCase() === str(req.warehouse).toLowerCase() ||
        str(w.ИдентификаторСклада || w.Идентификатор) === req.warehouse,
    );
    if (matches.length !== 1)
      return {
        status: "warehouse",
        warehouses: options.map((w) => ({ ref: str(w.Ref_Key), name: str(w.Description) })),
      };
    wh = matches[0]!.Ref_Key;
  }
  if (!wh) {
    const firstWarehouse = async (where: string) =>
      (
        await conn.client.getCollection(
          EDVS +
            buildQuery({
              filter: where,
              select: ["СкладОтправитель_Key"],
              top: 1,
            }),
        )
      ).value[0];
    const candidate = ref((await firstWarehouse(filter))?.СкладОтправитель_Key);
    if (
      candidate &&
      !(await firstWarehouse(and(filter, cmp("СкладОтправитель_Key", "ne", odataGuid(candidate)))))
    )
      wh = candidate;
  }
  if (!wh) {
    const warehouses = await warehouseOptions(conn, org);
    return {
      status: "warehouse",
      warehouses: warehouses.map((w) => ({ ref: str(w.Ref_Key), name: str(w.Description) })),
    };
  }
  const need = rows(kit.Комплектующие),
    proposed = check?.approved ?? req.proposedPlan,
    proposedRows = rows(proposed?.document.ИсходныеТовары),
    itemKeys = [...need.map((r) => str(r.Номенклатура_Key)), ...proposedRows.map((r) => str(r.Товар))];
  for (const [field, value] of Object.entries(req.answers ?? {})) {
    if (!field.startsWith("edvs_stock_") && !field.startsWith("edvs_replacement_")) continue;
    const name = replacementName(value);
    if (!name || /^\d+(?:[.,]\d+)?$/.test(name)) continue;
    if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(name)) itemKeys.push(name.toLowerCase());
    else {
      const candidates = await withTextFilter((term) =>
        collection(conn, ITEMS, {
          filter: term("Description", name),
          select: ["Ref_Key", "Description", "DeletionMark", "IsFolder"],
        }),
      );
      itemKeys.push(
        ...candidates
          .filter(
            (r) =>
              r.Ref_Key &&
              !r.DeletionMark &&
              !r.IsFolder &&
              str(r.Description).toLowerCase() === name.toLowerCase(),
          )
          .map((r) => str(r.Ref_Key)),
      );
    }
  }
  const ids = [...new Set(itemKeys)];
  const balances = await availableBalances(conn, org, wh, ids, date);
  const [history, catalogItems, meta] = await Promise.all([
    historyOf(conn, and(filter, linked("СкладОтправитель_Key", wh)), kit),
    byRefs(conn, ITEMS, [...itemKeys, kit.Номенклатура_Key]),
    conn.getMetadata(),
  ]);
  const sender: Row = {};
  if (history[0]) {
    for (const f of senderFields) sender[f] = history[0][f];
  }
  if (senderFields.some((f) => !str(sender[f])) || !Number(sender.СкладОтправительИдентификатор)) {
    const warehouse = (await warehouseOptions(conn, org)).find((r) => sameRef(r.Ref_Key, wh));
    if (!warehouse) throw new InputError("Выбранный виртуальный склад организации не найден.");
    const party = await supplierParty(conn, org, { warnings: [], checks: [] });
    Object.assign(sender, {
      СкладОтправитель_Key: wh,
      СкладОтправительНаименование: warehouse.Description,
      СкладОтправительИдентификатор:
        warehouse.ИдентификаторСклада || warehouse.Идентификатор || warehouse.КодСклада,
      ОтправительНаименование: party.name,
      ОтправительИдентификатор: party.bin,
      ОтправительАдрес: party.address,
    });
  }
  for (const suffix of ["Наименование", "Идентификатор", "Адрес"])
    sender["Получатель" + suffix] = sender["Отправитель" + suffix];
  const lastSources = new Map<string, string>();
  for (const h of history) {
    for (const r of [...rows(h.ИсходныеТовары)].sort((a, b) => Number(b.LineNumber) - Number(a.LineNumber))) {
      const key = str(r.Товар),
        src = ref(r.ИсточникПроисхождения_Key);
      if (src && ids.includes(key) && !lastSources.has(key)) lastSources.set(key, src);
    }
  }
  const sources = await byRefs(conn, SOURCES, [
    ...balances.map((b) => b.ИсточникПроисхождения_Key),
    ...lastSources.values(),
  ]);
  // Периодический регистр дополняет данные для ЭДВС. Его поля могут отсутствовать в справочнике.
  const items = Object.fromEntries(Object.entries(catalogItems).map(([key, item]) => [key, { ...item }]));
  await readClassifiers(conn, meta, items, date);
  const product = items[ref(kit.Номенклатура_Key)] ?? {};
  const relatedProducts = await similarProducts(conn, meta, product, date, req.answers);
  const requestedGoods = Object.entries(req.answers ?? {})
    .filter(([k]) => k.startsWith("edvs_goods_"))
    .map(([, v]) => goodsAnswer(v));
  const isGuid = (v: string) => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(v);
  const gsSet = target(meta, SOURCES, "ГСВС", "Catalog_ГСВС");
  const [esf, unitMaster, gsMaster, countries] = await Promise.all([
    byRefs(
      conn,
      ESF,
      Object.values(sources)
        .filter((s) => s.ДокументПартии_Type === "StandardODATA.Document_ЭСФ")
        .map((s) => s.ДокументПартии),
      ["Ref_Key", "Number", "Date", "ДатаОборота", "Товары", "DeletionMark"],
      "DeletionMark eq false",
    ),
    byRefs(conn, target(meta, KIT, "ЕдиницаИзмерения", "Catalog_КлассификаторЕдиницИзмерения"), [
      kit.ЕдиницаИзмерения_Key,
      ...need.map((r) => r.ЕдиницаИзмерения_Key),
      ...balances.map((b) => b.ЕдиницаИзмерения_Key),
      ...proposedRows.map((r) => r.ЕдиницаИзмерения_Key),
    ]),
    !meta.entities.has(gsSet)
      ? ({} as Record<string, Row>)
      : byRefs(conn, gsSet, [
          ...[
            ...Object.values(items),
            ...relatedProducts,
            ...Object.values(sources),
            ...proposedRows,
            ...rows(proposed?.document.Товары),
            ...history.flatMap((h) => rows(h.Товары)).filter((r) => sameRef(r.Товар, kit.Номенклатура_Key)),
          ].map((s) => s.ГСВС_Key),
          ...requestedGoods.filter(isGuid),
        ]),
    collection(conn, COUNTRIES, {
      filter: or(
        contains("КодАльфа2", "KZ"),
        ...Array.from(
          new Set(
            Object.values(sources)
              .map((s) => ref(s.СтранаПроисхожденияТовара_Key))
              .filter(Boolean),
          ),
          (k) => linked("Ref_Key", k),
        ),
      ),
      select: ["Ref_Key", "КодАльфа2"],
    }),
  ]);
  const countryCodes = Object.fromEntries(countries.map((r) => [str(r.Ref_Key), str(r.КодАльфа2)]));
  const gsMeta = meta.entities.get(gsSet);
  if (gsMeta) {
    const names = gsMeta.properties.map((p) => p.name);
    const tn = str(req.answers?.["edvs_tn_" + kit.Номенклатура_Key] || product.КодТНВЭД).match(
      /\d{10}$/u,
    )?.[0];
    const codeFields = ["СоставнойКодГСВС", "СоставнойКод", "Code"].filter((f) => names.includes(f));
    if (tn && !ref(product.ГСВС_Key) && codeFields.length) {
      const matching = (
        await conn.client.getCollection(
          gsSet +
            buildQuery({
              filter: or(...codeFields.map((f) => "substringof(" + odataString("-" + tn) + "," + f + ")")),
              top: 40,
            }),
        )
      ).value;
      for (const row of matching)
        if (row.Ref_Key && !row.DeletionMark && codeFields.some((f) => str(row[f]).endsWith("-" + tn)))
          gsMaster[str(row.Ref_Key)] = row;
    }
    for (const value of new Set(requestedGoods.filter((v) => !isGuid(v)))) {
      if (!codeFields.length) continue;
      const candidates = await withTextFilter((term) =>
        collection(conn, gsSet, {
          filter: or(...codeFields.map((field) => term(field, value))),
        }),
      );
      for (const row of candidates)
        if (row.Ref_Key && codeFields.some((field) => str(row[field]) === value)) gsMaster[row.Ref_Key] = row;
    }
  }
  const goodsCodes: Record<string, string> = {};
  for (const [id, record] of Object.entries(gsMaster)) {
    if (record.DeletionMark) continue;
    const field = ["СоставнойКодГСВС", "СоставнойКод"].find((field) => Object.hasOwn(record, field));
    if (field) goodsCodes[id] = str(record[field]);
    else if (/^\d[\d.]+-\d+$/.test(str(record.Code))) goodsCodes[id] = str(record.Code);
  }
  const directoryGoods = { ...goodsCodes };
  for (const h of history)
    for (const r of [...rows(h.Товары), ...rows(h.ИсходныеТовары)]) {
      const key = ref(r.ГСВС_Key);
      if (key && !Object.hasOwn(goodsCodes, key) && r.СоставнойКодГСВС)
        goodsCodes[key] = str(r.СоставнойКодГСВС);
    }
  const [postings, finalKit, finalBalances] = await Promise.all([
    collection(conn, "AccountingRegister_Типовой/RecordsWithExtDimensions", {
      filter: recorderFilter(KIT, basisRef),
    }),
    check ? getRow(conn, KIT, basisRef) : kit,
    check ? availableBalances(conn, org, wh, ids, date) : balances,
  ]);
  validateKit(finalKit, org);
  if (str(finalKit.Date) > date) return { status: "review", message: "Дата ЭДВС раньше даты комплектации." };
  const unitRatios: Record<string, number> = {};
  const ambiguous = new Set<string>();
  const addRatio = (item: string, unit: string, factor: unknown) => {
    const key = componentKey(item, unit),
      value = Number(factor);
    if (!item || !unit || !Number.isFinite(value) || value <= 0 || ambiguous.has(key)) return;
    if (unitRatios[key] !== undefined && unitRatios[key] !== value) {
      delete unitRatios[key];
      ambiguous.add(key);
    } else unitRatios[key] = value;
  };
  for (const u of Object.values(unitMaster)) {
    if (!u.DeletionMark)
      addRatio(ref(u.Owner_Key || u.Владелец_Key || u.Номенклатура_Key), ref(u.Ref_Key), u.Коэффициент);
  }
  // Упаковки со ссылкой на классификатор задают коэффициент только для своего владельца.
  const packagingSets = Object.keys(req.answers ?? {}).some(
    (k) => k.startsWith("edvs_stock_") || k.startsWith("edvs_replacement_"),
  )
    ? ["Catalog_ЕдиницыИзмерения", "Catalog_УпаковкиЕдиницыИзмерения", "Catalog_УпаковкиНоменклатуры"]
    : [];
  for (const set of packagingSets) {
    const fields = meta.entities.get(set)?.properties.map((p) => p.name) ?? [];
    const owner = ["Номенклатура_Key", "Owner_Key", "Владелец_Key"].find((f) => fields.includes(f));
    const u = [
      "ЕдиницаПоКлассификатору_Key",
      "ЕдиницаИзмерения_Key",
      "ЕдиницаИзмеренияПоКлассификатору_Key",
    ].find((f) => fields.includes(f));
    if (!owner || !u || !fields.includes("Коэффициент")) continue;
    for (const row of await collection(conn, set, { filter: or(...ids.map((k) => linked(owner, k))) }))
      if (!row.DeletionMark) addRatio(ref(row[owner]), ref(row[u]), row.Коэффициент);
  }
  const snapshot: Snapshot = {
    at: date,
    lotChoices: req.lotChoices,
    kit: finalKit,
    relatedProducts,
    unitRatios,
    sender,
    history,
    balances: finalBalances,
    postings,
    sources,
    esf,
    items,
    unitCodes: labels(unitMaster, ["Code"]),
    unitNames: labels(unitMaster, ["Description"]),
    goodsCodes,
    countryCodes,
    kz: str(countries.find((r) => r.КодАльфа2 === "KZ")?.Ref_Key),
  };
  let fields;
  try {
    fields = resolveEdvsFields(snapshot, req.answers, directoryGoods, catalogItems);
  } catch (error) {
    if (!(error instanceof LotSelectionError) || !Object.keys(req.lotChoices ?? {}).length) throw error;
    const again = resolveEdvsFields(
      { ...snapshot, lotChoices: {} },
      req.answers,
      directoryGoods,
      catalogItems,
    );
    const questions = again.result.choices.filter((q) => Object.hasOwn(req.lotChoices!, q.field));
    if (!questions.length) {
      for (const [field] of Object.entries(req.lotChoices!)) {
        const [, item, unit] = field.split("_");
        const sample = rows(again.result.plan.document.ИсходныеТовары).find(
          (r) => sameRef(r.Товар, item) && sameRef(r.ЕдиницаИзмерения_Key, unit),
        );
        if (!sample) continue;
        const key = ref(sample.ИсточникПроисхождения_Key);
        const index = rows(again.result.plan.document.ИсходныеТовары).indexOf(sample);
        const batch = again.result.plan.batches[index]!;
        if (key)
          questions.push({
            field,
            allow_custom: true,
            question: "Уточните ЭСФ и строку для «" + str(sample.ТоварНаименование) + "».",
            options: [
              {
                value: key,
                label: "ЭСФ № " + batch.number + ", стр. " + batch.lines.join(", "),
                hint: "Количество " + sample.Количество,
                recommended: true,
              },
            ],
          });
      }
    }
    return {
      status: "review",
      message: error.message,
      choices: questions.length ? questions : again.questions,
    };
  }
  const { plan, problems, choices } = fields.result;
  if (fields.questions.length || problems.length)
    return {
      status: "review",
      message: problems.join(" ") || fields.questions.map((q) => q.question).join(" "),
      ...(fields.questions.length ? { choices: fields.questions } : {}),
    };
  if (choices.length && !proposed) return { status: "origin", choices };
  const normal: Plan = {
    ...plan,
    ...(fields.catalogChanges.length ? { catalogChanges: fields.catalogChanges } : {}),
  };
  // Снимок основания одинаков у всех способов распределить те же физические партии.
  const automatic = Object.keys(req.lotChoices ?? {}).length
    ? buildEdvs({ ...fields.snapshot, lotChoices: {} }).plan
    : plan;
  const basisVersion = version({ ...normal, ...automatic }, postings);
  const fresh = { ...(proposed ? catalogScope(normal, proposed) : normal), basisVersion };
  if (proposed && (!proposed.basisVersion || proposed.basisVersion === basisVersion)) {
    try {
      const approved = catalogForDocument(normal, proposed);
      for (const change of approved.catalogChanges ?? []) {
        if (change.field === "ГСВС_Key" && !directoryGoods[str(change.value)])
          throw new InputError("ГСВС для записи в номенклатуру не подтверждён справочником 1С.");
      }
      const changes = [...fields.notes, ...validateEditedPlan(fields.snapshot, normal, approved, meta)];
      return { status: "ready", plan: approved, ...(changes.length ? { changes } : {}) };
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      return { status: "review", message: error.message, currentPlan: fresh };
    }
  }
  if (req.proposedPlan)
    return {
      status: "review",
      message: "Изменились состав комплектующих, стоимость или остатки. Пересмотрите обновлённую карточку.",
      currentPlan: fresh,
    };
  return { status: "ready", plan: fresh, ...(fields.notes.length ? { changes: fields.notes } : {}) };
}
