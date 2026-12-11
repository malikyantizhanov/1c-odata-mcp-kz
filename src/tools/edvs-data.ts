import type { Connection } from "../context.js";
import { InputError } from "../errors.js";
import { recorderFilter } from "../odata/accounting.js";
import { fetchAll } from "../odata/pagination.js";
import { and, buildQuery, cmp, or, odataGuid, odataString, type QueryOptions } from "../odata/query.js";
import type { ODataEntity as Row, MetadataMap } from "../types/odata.js";
import { supplierParty } from "./esf-fill.js";
import {
  buildEdvs,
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
  type Plan,
} from "./edvs-plan.js";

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

export async function existingEdvs(conn: Connection, org: string, basis: string) {
  return collection(conn, EDVS, {
    filter: and(linked("Организация_Key", org), composite("ДокументОснование", KIT, basis)),
    select: [
      "Ref_Key",
      "Number",
      "Date",
      "Posted",
      "DeletionMark",
      "ДокументОснование",
      "ДокументОснование_Type",
    ],
  });
}

async function byRefs(conn: Connection, set: string, keys: Iterable<unknown>, select?: string[]) {
  const ids = [...new Set(Array.from(keys, ref).filter(Boolean))];
  const result: Record<string, Row> = {};
  // Короткие фильтры укладываются в длину URL прокси 1С. Коллекции читаются страницами.
  for (let i = 0; i < ids.length; i += 24) {
    const batch = await collection(conn, set, {
      filter: or(...ids.slice(i, i + 24).map((id) => linked("Ref_Key", id))),
      select,
    });
    for (const row of batch) if (row.Ref_Key) result[row.Ref_Key] = row;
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
      product ||= rows(h.Товары).some((r) => r.Товар === kit.Номенклатура_Key);
      for (const r of rows(h.ИсходныеТовары)) {
        if (ref(r.ИсточникПроисхождения_Key)) sources.add(str(r.Товар));
        units.add(str(r.Товар) + "/" + str(r.ЕдиницаИзмерения_Key));
      }
    }
    if (
      page.value.length < 40 ||
      (product &&
        need.every(
          (r) =>
            sources.has(str(r.Номенклатура_Key)) &&
            units.has(str(r.Номенклатура_Key) + "/" + str(r.ЕдиницаИзмерения_Key)),
        ))
    )
      break;
  }
  return history;
}

export interface Request {
  basisRef: string;
  organizationRef: string;
  date: string;
  warehouseRef?: string;
  warehouse?: string;
}
export type Preparation =
  | { status: "ready"; plan: Plan }
  | { status: "existing"; documents: Row[] }
  | { status: "warehouse"; warehouses: { ref: string; name: string }[] }
  | { status: "review"; message: string };

export async function prepareKitting(
  conn: Connection,
  req: Request,
  ownDraft?: string,
): Promise<Preparation> {
  const { basisRef, organizationRef: org, date } = req;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(date) || !Number.isFinite(Date.parse(date + "Z")))
    throw new InputError("Укажите дату и время ЭДВС.");
  const [kit, existing] = await Promise.all([getRow(conn, KIT, basisRef), existingEdvs(conn, org, basisRef)]);
  const others = existing.filter((d) => d.Ref_Key !== ownDraft);
  if (others.length) return { status: "existing", documents: others };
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
    itemKeys = need.map((r) => str(r.Номенклатура_Key));
  const condition = and(linked("Организация_Key", org), linked("Склад_Key", wh));
  const balances: Row[] = [];
  const ids = [...new Set(itemKeys)];
  for (let i = 0; i < ids.length; i += 16) {
    const items = or(...ids.slice(i, i + 16).map((id) => composite("Номенклатура", ITEMS, id)));
    const path =
      VS + "/Balance(Period=datetime'" + date + "',Condition=" + odataString(and(condition, items)) + ")";
    balances.push(...(await collection(conn, path, {})));
  }
  const [history, postings, items, meta] = await Promise.all([
    historyOf(conn, and(filter, linked("СкладОтправитель_Key", wh)), kit),
    collection(conn, "AccountingRegister_Типовой/RecordsWithExtDimensions", {
      filter: recorderFilter(KIT, basisRef),
    }),
    byRefs(conn, ITEMS, [...itemKeys, kit.Номенклатура_Key]),
    conn.getMetadata(),
  ]);
  const sender: Row = {};
  if (history[0]) {
    for (const f of senderFields) sender[f] = history[0][f];
  }
  if (senderFields.some((f) => !str(sender[f])) || !Number(sender.СкладОтправительИдентификатор)) {
    const warehouse = (await warehouseOptions(conn, org)).find((r) => r.Ref_Key === wh);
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
  const product = items[str(kit.Номенклатура_Key)];
  const info = meta.entities.get("InformationRegister_СведенияОНоменклатуреГСВС");
  if (
    product &&
    !ref(product.ГСВС_Key) &&
    !history.some((h) => rows(h.Товары).some((r) => r.Товар === product.Ref_Key)) &&
    info
  ) {
    const k = str(product.Ref_Key);
    const field = info.properties.find((p) => ["Номенклатура_Key", "Номенклатура"].includes(p.name))?.name;
    if (field) {
      const records = await collection(conn, info.entitySet, {
        filter: field.endsWith("_Key") ? linked(field, k) : composite(field, ITEMS, k),
      });
      const effective = records.filter((r) => r.Active !== false && (!r.Period || str(r.Period) <= date));
      const latest = effective.reduce(
        (period, row) => (str(row.Period) > period ? str(row.Period) : period),
        "",
      );
      const gs = new Set(
        effective
          .filter((r) => str(r.Period) === latest)
          .map((r) => ref(r.ГСВС_Key))
          .filter(Boolean),
      );
      if (gs.size === 1) product.ГСВС_Key = [...gs][0];
    }
  }
  const gsSet = target(meta, SOURCES, "ГСВС", "Catalog_ГСВС");
  const [esf, unitMaster, gsMaster, countries] = await Promise.all([
    byRefs(
      conn,
      ESF,
      Object.values(sources)
        .filter((s) => s.ДокументПартии_Type === "StandardODATA.Document_ЭСФ")
        .map((s) => s.ДокументПартии),
      ["Ref_Key", "Number", "Date", "ДатаОборота", "Товары"],
    ),
    byRefs(conn, target(meta, KIT, "ЕдиницаИзмерения", "Catalog_КлассификаторЕдиницИзмерения"), [
      kit.ЕдиницаИзмерения_Key,
      ...need.map((r) => r.ЕдиницаИзмерения_Key),
    ]),
    !meta.entities.has(gsSet)
      ? ({} as Record<string, Row>)
      : byRefs(conn, gsSet, [product?.ГСВС_Key, ...Object.values(sources).map((s) => s.ГСВС_Key)]),
    collection(conn, COUNTRIES, {
      filter: or(
        "КодАльфа2 eq 'KZ'",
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
  const goodsCodes = labels(gsMaster, ["СоставнойКодГСВС", "СоставнойКод"]);
  for (const [id, record] of Object.entries(gsMaster)) {
    const code = str(record.Code);
    if (!goodsCodes[id] && /^\d[\d.]+-\d+$/.test(code)) goodsCodes[id] = code;
  }
  for (const h of history)
    for (const r of [...rows(h.Товары), ...rows(h.ИсходныеТовары)]) {
      const key = ref(r.ГСВС_Key);
      if (key && !goodsCodes[key] && r.СоставнойКодГСВС) goodsCodes[key] = str(r.СоставнойКодГСВС);
    }
  const { plan, problems } = buildEdvs({
    at: date,
    kit,
    sender,
    history,
    balances,
    postings,
    sources,
    esf,
    items,
    unitCodes: labels(unitMaster, ["Code"]),
    goodsCodes,
    countryCodes,
    kz: str(countries.find((r) => r.КодАльфа2 === "KZ")?.Ref_Key),
  });
  return problems.length ? { status: "review", message: problems.join(" ") } : { status: "ready", plan };
}
