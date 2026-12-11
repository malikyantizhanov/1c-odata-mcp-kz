import { basisFingerprint } from "./import-state.js";
import { sntNumberConflict } from "../odata/snt-series.js";
import { continuousSntNumbers, importTool } from "./import-goods.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Connection, ServerContext } from "../context.js";
import { InputError } from "../errors.js";
import { ODataError } from "../odata/errors.js";
import { vatKey, vatPercent, isWithoutVat, vatRateRefs } from "./write-kz.js";
import { fetchAll, fetchByKeys } from "../odata/pagination.js";
import { requireEntity } from "../odata/publication.js";
import { and, buildQuery, cmp, odataGuid, or } from "../odata/query.js";
import { createResultSchema } from "../schemas/output.js";
import type { ODataEntity } from "../types/odata.js";
import { databaseField, dateField, ok } from "./_shared.js";
import { fitToMetadata } from "./esf-create.js";
import { formatNumber, planEsfNumber, splitNumber } from "./esf-fill.js";
import { confirmField, createOrPreview, stripForCopy } from "./write.js";
import { docDate, kzNow } from "../odata/kz-time.js";

/**
 * Черновик исходящей СНТ (сопроводительной накладной на товары) по реализации — по образцу прошлой СНТ этому же
 * покупателю. Создать СНТ «на основании» через OData нельзя (заполнение формы 1С не вызывается), а собрать с нуля
 * все ~230 реквизитов ИС ЭСФ (грузоотправитель/получатель, транспорт, ТН ВЭД, признак происхождения, валютный
 * контроль) — значит наугад: по СНТ баз прода (12.11.2026) отказы ИС ЭСФ — как раз «код ТН ВЭД не соответствует
 * признаку происхождения», «не заполнено поле Нерезидент». Поэтому шапка и строки берутся из образца, а основание,
 * даты, курс, количество и суммы — из реализации. Поля обмена с ИС не переносятся; черновик — как у СНТ, созданной в
 * 1С: Статус «Черновик», Состояние «Сформирован». Подписание и отправка — только в 1С.
 */

export const SNT = "Document_СНТ";
const SALE = "Document_РеализацияТоваровУслуг";
const EMPTY_GUID = "00000000-0000-0000-0000-000000000000";
const GUID = z.string().regex(/^\{?[0-9a-fA-F-]{36}\}?$/, "Ref_Key — GUID");
const guidOf = (s: string) => s.replace(/[{}']/g, "").toLowerCase();
const isRef = (v: unknown): v is string => typeof v === "string" && v !== "" && v !== EMPTY_GUID;
const same = (a: unknown, b: unknown) => String(a ?? "").toLowerCase() === String(b ?? "").toLowerCase();
const money = (v: unknown) => Math.round(Number(v ?? 0) * 100) / 100;
const str = (v: unknown) => (v === undefined || v === null ? "" : String(v).trim());
const day = (v: unknown) => str(v).slice(0, 10);

/** СНТ, по которым новую по тому же основанию не создаём (живые): всё, кроме отозванных, аннулированных и ошибочных. */
export const DEAD_STATUSES = new Set(["Отозван", "Аннулирован", "Ошибочный"]);
/** Образец — исходящая СНТ, принятая ИС или черновик: её реквизиты проверены (ошибочная — нет). */
export const SAMPLE_STATUSES = new Set(["Подтвержден", "НеПросмотрен", "Доставленный", "Черновик"]);
/** Поля обмена с ИС ЭСФ и прошлого состояния — в новый черновик не переносим. */
export const SNT_EXCHANGE_FIELDS = [
  "Идентификатор",
  "РегистрационныйНомерИСЭСФ",
  "ДатаРегистрацииИСЭСФ",
  "ДатаОтзыва",
  "Причина",
  "НомерСНТ",
  "Статус",
  "Состояние",
  "Комментарий",
];
const EXCHANGE_PREFIXES = ["ЭЦП", "ДатаПодпис", "ДатаПодтвержд"];

export async function getDoc(
  conn: Connection,
  set: string,
  ref: string,
  label: string,
): Promise<ODataEntity> {
  try {
    return await conn.client.getEntity(`${set}(guid'${guidOf(ref)}')${buildQuery({})}`);
  } catch (e) {
    if (e instanceof ODataError && e.kind === "not_found")
      throw new InputError(`${label} ${ref} не найден в базе.`);
    throw e;
  }
}

/** НомерСНТ нового черновика — в формате образца: как номер документа без префикса или коротким числом. */
export function sntNumberLike(sample: ODataEntity, number: string): string | undefined {
  const was = str(sample["НомерСНТ"]);
  const sampleNo = splitNumber(sample["Number"]);
  const next = splitNumber(number);
  if (!was || !sampleNo || !next) return undefined;
  const sampleDigits = str(sample["Number"]).slice(sampleNo.prefix.length);
  if (was === sampleDigits) return number.slice(next.prefix.length);
  if (/^\d+$/.test(was) && Number(was) === sampleNo.value) return String(next.value);
  return undefined;
}

/** В некоторых публикациях фильтр по составному типу основания возвращает пустую выборку. */
export async function sntsOnBases(conn: Connection, set: string, bases: Set<string>) {
  const select = [
    "Ref_Key",
    "Number",
    "НомерСНТ",
    "Date",
    "Статус",
    "DeletionMark",
    "ВидОперации",
    "ВидВвоза",
    "Направление",
    "Организация_Key",
    "Контрагент_Key",
    "ДокументОснование",
    "ДокументОснование_Type",
  ];
  const load = async (filter: string) => {
    const matched: ODataEntity[] = [];
    const top = conn.behavior.pageSize;
    for (let skip = 0; ; skip += top) {
      const { value } = await conn.client.getCollection(
        SNT + buildQuery({ filter, select, orderby: "Ref_Key", top, skip }),
      );
      matched.push(
        ...value.filter((r) => bases.has(guidOf(str(r.ДокументОснование))) && r.Направление === "Исходящий"),
      );
      if (value.length < top) return matched;
    }
  };
  let linked: ODataEntity[] = [];
  try {
    linked = await load(
      or(...[...bases].map((ref) => "ДокументОснование eq cast(" + odataGuid(ref) + ", '" + set + "')")),
    );
  } catch (error) {
    if (!(
      error instanceof ODataError &&
      (error.kind === "bad_request" || error.kind === "server" || error.status === 500)
    ))
      throw error;
  }
  if (bases.size > 1 || !linked.some((r) => !r.DeletionMark)) {
    // Даже ошибочные организация или контрагент в шапке не снимают связь с основанием.
    const fallback = await load("DeletionMark eq false");
    linked = [...new Map([...linked, ...fallback].map((r) => [r.Ref_Key, r])).values()];
  }
  return linked;
}

export async function planSntNumber(
  conn: Connection,
  date: string,
  org: string,
  sample: ODataEntity,
  identity: string[],
  source = identity,
) {
  const planned = await planEsfNumber(conn, SNT, date, org);
  const parts = splitNumber(planned.number);
  if (!parts) throw new InputError("Уточните серию и номер СНТ.");
  const { occupied, reserved } = await conn.client.pendingSntNumbers(org, date.slice(0, 4), identity, source);
  if (
    reserved?.Number &&
    reserved.НомерСНТ &&
    !occupied.has(reserved.НомерСНТ) &&
    !(await sntNumberConflict(conn.client, {
      Организация_Key: org,
      Date: date,
      Number: reserved.Number,
      НомерСНТ: reserved.НомерСНТ,
    }))
  )
    return { ...planned, number: reserved.Number, short: reserved.НомерСНТ };
  for (let n = parts.value; Number.isSafeInteger(n); n++) {
    const number = formatNumber(parts.prefix, n, parts.width);
    const short = sntNumberLike(sample, number);
    if (!short) throw new InputError("Уточните формат короткого номера СНТ по образцу.");
    if (
      !occupied.has(short) &&
      !(await sntNumberConflict(conn.client, {
        Организация_Key: org,
        Date: date,
        Number: number,
        НомерСНТ: short,
      }))
    )
      return { ...planned, number, short };
  }
  throw new InputError("Уточните серию номера СНТ.");
}

export function registerSntCreateTools(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "write.snt.create_draft",
    {
      title: "Черновик исходящей СНТ по реализации",
      description:
        "Создаёт НЕпроведённый черновик исходящей СНТ (Document_СНТ) по реализации товаров (basisRef) — по образцу " +
        "прошлой СНТ этому же покупателю (sampleRef или последняя принятая ИС ЭСФ): из образца — грузоотправитель и " +
        "грузополучатель, адреса, транспорт, договор поставки, валютный контроль, а в строках — код ТН ВЭД, единица, " +
        "признак происхождения; из реализации — основание, дата отгрузки, курс, количество, цена и суммы. Номер — " +
        "следующий по нумератору СНТ организации (формат НомерСНТ — как у образца). Поля обмена с ИС ЭСФ (рег. номер, " +
        "идентификатор, ЭЦП, статусы) не переносятся: Статус «Черновик», Состояние «Сформирован». Отказ: в реализации " +
        "нет товаров; по ней уже есть живая СНТ; у покупателя нет прошлой СНТ-образца (первую оформите в 1С «на " +
        "основании»); в образце нет строки для товара реализации. Подписание ЭЦП и отправка — только в 1С. " +
        "Предпросмотр по умолчанию; создание — confirm=true с operationId после согласия бухгалтера.",
      inputSchema: {
        database: databaseField,
        basisRef: GUID.describe("Ref_Key реализации товаров и услуг"),
        sampleRef: GUID.describe(
          "Ref_Key СНТ-образца (по умолчанию — последняя СНТ этому покупателю)",
        ).optional(),
        date: dateField("Дата СНТ (по умолчанию — сегодня)").optional(),
        shipmentDate: dateField("Дата отгрузки (по умолчанию — дата реализации)").optional(),
        confirm: confirmField,
      },
      outputSchema: createResultSchema,
    },
    (a) =>
      importTool(ctx, "write.snt.create_draft", a, async (conn, identity, confirm) => {
        const { basisRef, sampleRef, date, shipmentDate } = a;
        const set = await requireEntity(conn, [SNT], "Документ «СНТ» (сопроводительная накладная на товары)");
        const saleSet = await requireEntity(conn, [SALE], "Документ «Реализация товаров и услуг»");
        const warnings: string[] = [];
        const checks: string[] = [];
        const refuse: string[] = [];
        const sale = await getDoc(conn, saleSet, basisRef, "Реализация");
        if (sale["DeletionMark"] === true) refuse.push("Реализация помечена на удаление.");
        if (sale["Posted"] !== true) warnings.push("Реализация не проведена — проведите её до отправки СНТ.");
        const org = isRef(sale["Организация_Key"]) ? String(sale["Организация_Key"]) : undefined;
        const cp = isRef(sale["Контрагент_Key"]) ? String(sale["Контрагент_Key"]) : undefined;
        if (!org) refuse.push("В реализации не указана организация.");
        if (!cp) refuse.push("В реализации не указан контрагент.");
        const goods = (sale["Товары"] as ODataEntity[] | undefined) ?? [];
        if (goods.some((row) => !isRef(row.Номенклатура_Key)))
          refuse.push("Уточните номенклатуру в строках реализации: у одного из товаров отсутствует ссылка.");
        if (!goods.length) refuse.push("В реализации нет строк товаров — СНТ оформляют на товары.");
        if (refuse.length)
          throw new InputError(`СНТ не создана — проверки не пройдены:\n- ${refuse.join("\n- ")}`);

        const requestedOperation =
          str(sale.ВидОперацииСНТ) ||
          (["Вывоз", "Реализация"].includes(str(sale.ВидОперации)) ? str(sale.ВидОперации) : "");
        const sameSale = (s: ODataEntity) =>
          !s.DeletionMark &&
          s.Направление === "Исходящий" &&
          same(s.Организация_Key, org) &&
          same(s.Контрагент_Key, cp) &&
          (!requestedOperation || str(s.ВидОперации) === requestedOperation) &&
          s.ВидОперации !== "Ввоз" &&
          s.ДокументОснование_Type === "StandardODATA." + SALE &&
          (!isRef(s.Поставщик) || same(s.Поставщик, org)) &&
          (!isRef(s.Получатель) || same(s.Получатель, cp));
        const matchesSale = (s: ODataEntity) => sameSale(s) && SAMPLE_STATUSES.has(str(s.Статус));
        const lookup = async () => {
          const related = await sntsOnBases(conn, SALE, new Set([guidOf(basisRef)]));
          const refs = related.filter((r) => !r.DeletionMark).map((r) => str(r.Ref_Key));
          if (refs.length > 1) throw new InputError("По реализации несколько СНТ. Сверьте их в 1С.");
          return refs.length ? getDoc(conn, SNT, refs[0]!, "СНТ") : undefined;
        };
        const live = await lookup();
        if (live) {
          const suitable = sameSale(live) && !!str(live.Статус) && !DEAD_STATUSES.has(str(live.Статус));
          const problem = suitable
            ? confirm
              ? await conn.client.agreedImportDifference(live)
              : undefined
            : "СНТ № " +
              (live.НомерСНТ || live.Number) +
              " по этой реализации имеет другой вид операции, стороны или статус (" +
              str(live.Статус) +
              "). Сверьте её в 1С.";
          return ok({
            dryRun: !confirm,
            existing: true,
            created: false,
            ref: live.Ref_Key,
            number: live.Number,
            sntNumber: live.НомерСНТ,
            payload: live,
            ...(problem ? { problem } : {}),
            note:
              "По реализации уже есть СНТ № " +
              (live.НомерСНТ || live.Number) +
              " от " +
              day(live.Date) +
              ", статус " +
              str(live.Статус) +
              ".",
          });
        }
        checks.push("по реализации живой СНТ ещё нет");

        const { rows: ofBuyer, truncated } = await fetchAll(
          conn.client,
          set,
          {
            filter: and(
              cmp("DeletionMark", "eq", "false"),
              cmp("Организация_Key", "eq", odataGuid(guidOf(org!))),
              cmp("Контрагент_Key", "eq", odataGuid(guidOf(cp!))),
            ),
            // Без $select: строки ТоварыВС нужны, чтобы выбрать образец со всеми товарами реализации.
          },
          conn.behavior.pageSize,
          conn.behavior.maxRows,
        );
        if (truncated)
          throw new InputError(
            "Не удалось проверить все СНТ покупателя на дубли и выбрать образец по реализации.",
          );
        const sections = ["ТоварыВС", "ТоварыЭкспортныйКонтроль"] as const;
        const sampleRows = (s: ODataEntity, section: string) =>
          (s[section] as ODataEntity[] | undefined) ?? [];
        let sample: ODataEntity | undefined;
        if (sampleRef) {
          sample = await getDoc(conn, set, sampleRef, "СНТ-образец");
          if (!matchesSale(sample))
            throw new InputError(
              "Образец должен быть исходящей СНТ по реализации этой организации этому покупателю.",
            );
        } else {
          const picks = ofBuyer.filter(matchesSale).sort((a, b) => str(b.Date).localeCompare(str(a.Date)));
          if (new Set(picks.map((r) => str(r.ВидОперации))).size > 1)
            throw new InputError(
              "У покупателя есть СНТ по реализации с разными видами операции. Укажите СНТ-образец (sampleRef).",
            );
          const operation = picks[0]?.ВидОперации;
          const pick =
            picks.find(
              (r) =>
                r.ВидОперации === operation &&
                goods.every((g) =>
                  sections.some((section) =>
                    sampleRows(r, section).some((x) => same(x.Товар, g.Номенклатура_Key)),
                  ),
                ),
            ) ?? picks[0];
          if (pick) sample = pick;
        }
        if (!sample)
          throw new InputError(
            "СНТ не создана: у покупателя нет прошлой СНТ-образца — коды ТН ВЭД, признак происхождения, транспорт и " +
              "валютный контроль взять негде. Первую СНТ этому покупателю оформите в 1С («Создать на основании» " +
              "реализации), дальше черновики — по её образцу.",
          );
        checks.push(`образец — СНТ № ${str(sample["Number"])} от ${day(sample["Date"])}`);

        const docDay = date ?? kzNow().date;
        const seriesSample = sntNumberLike(sample, str(sample.Number))
          ? sample
          : ofBuyer
              .filter((r) => matchesSale(r) && r.ВидОперации === sample.ВидОперации)
              .sort((a, b) => str(b.Date).localeCompare(str(a.Date)))
              .find((r) => sntNumberLike(r, str(r.Number)));
        if (!seriesSample) throw new InputError("Уточните формат короткого номера СНТ по образцу.");
        const planned = await planSntNumber(conn, docDay, org!, seriesSample, identity);
        checks.push(`номер ${planned.number} — ${planned.how.replace(/ЭСФ/g, "СНТ")}`);

        const payload = stripForCopy(sample);
        for (const k of Object.keys(payload))
          if (SNT_EXCHANGE_FIELDS.includes(k) || EXCHANGE_PREFIXES.some((p) => k.startsWith(p)))
            delete payload[k];
        if (Array.isArray(payload["Ошибки"])) payload["Ошибки"] = [];
        const baseRows = new Map<string, { section: (typeof sections)[number]; row: ODataEntity }>();
        for (const section of sections) {
          for (const row of sampleRows(sample, section)) {
            const ref = guidOf(str(row.Товар));
            if (
              baseRows.has(ref) &&
              baseRows.get(ref)!.section !== section &&
              goods.some((g) => same(g.Номенклатура_Key, ref))
            )
              throw new InputError("Уточните раздел товара реализации: он есть в двух разделах образца.");
            baseRows.set(ref, { section, row });
          }
        }
        const grouped: Record<(typeof sections)[number], ODataEntity[]> = {
          ТоварыВС: [],
          ТоварыЭкспортныйКонтроль: [],
        };
        const continuous = continuousSntNumbers(sample);
        const includesVat = sale["СуммаВключаетНДС"] === true;
        const exemptRef =
          sale.УчитыватьНДС === false ? (await vatRateRefs(conn, ["без ндс"])).get("без ндс") : undefined;
        if (sale.УчитыватьНДС === false && !exemptRef)
          throw new InputError("Для реализации без учёта НДС требуется ставка «Без НДС» в справочнике.");
        const rateRefs = exemptRef ? [] : goods.map((g) => g.СтавкаНДС_Key).filter(isRef);
        const rates = new Map(
          (await fetchByKeys(conn.client, "Catalog_СтавкиНДС", rateRefs)).rows.map((r) => [
            str(r.Ref_Key),
            vatKey(str(r.Description)),
          ]),
        );

        const missing: string[] = [];
        const rows = goods.map((g, i) => {
          const match = baseRows.get(guidOf(str(g["Номенклатура_Key"])));
          if (!match) {
            missing.push(`строка ${i + 1} (Номенклатура_Key ${str(g["Номенклатура_Key"])})`);
            return {};
          }
          const { row: base, section } = match;
          const qty = Number(g["Количество"] ?? 0);
          const vat = money(g["СуммаНДС"]);
          const sum = money(g["Сумма"]);
          const without = money(includesVat ? sum - vat : sum);
          const row: Record<string, unknown> = {
            ...Object.fromEntries(
              Object.entries(base).filter(
                ([k]) => !["Ref_Key", "LineNumber"].includes(k) && !k.includes("@"),
              ),
            ),
            LineNumber: grouped[section].length + 1,
            НомерСтрокиСНТ: continuous ? i + 1 : grouped[section].length + 1,
            Товар: guidOf(str(g["Номенклатура_Key"])),
            Количество: qty,
            Цена: qty ? money(without / qty) : money(g["Цена"]),
            СуммаБезНалогов: without,
            ОборотПоРеализации: without,
            Сумма: money(without + vat),
          };
          const rateRef = exemptRef ?? str(g.СтавкаНДС_Key);
          const rate = exemptRef
            ? "без ндс"
            : isRef(rateRef)
              ? rates.get(rateRef)
              : g.БезНДС === true
                ? "без ндс"
                : g.СтавкаНДСЧисло != null && g.БезНДС === false
                  ? str(g.СтавкаНДСЧисло) + "%"
                  : undefined;
          if (
            !rate ||
            (!isWithoutVat(rate) && !/^\d+(?:[.,]\d+)?%$/.test(rate)) ||
            (vat !== 0 && vatPercent(rate) === 0) ||
            (!exemptRef && g.СтавкаНДСЧисло != null && Number(g.СтавкаНДСЧисло) !== vatPercent(rate)) ||
            (!exemptRef && typeof g.БезНДС === "boolean" && g.БезНДС !== isWithoutVat(rate))
          )
            throw new InputError("Сверьте ставку и сумму НДС строки реализации " + (i + 1) + ".");
          row.СтавкаНДС_Key = rateRef || EMPTY_GUID;
          row.СуммаНДС = vat;
          row.СтавкаНДСЧисло = vatPercent(rate);
          row.БезНДС = isWithoutVat(rate);
          grouped[section].push(row);
          return row;
        });
        if (missing.length)
          throw new InputError(
            `СНТ не создана: в образце (СНТ № ${str(sample["Number"])}) нет строк для товаров реализации — ${missing.join(
              "; ",
            )}. Код ТН ВЭД, единицу и признак происхождения взять негде: добавьте товар в СНТ в 1С или выберите другой образец (sampleRef).`,
          );
        const total = money(rows.reduce((s, r) => s + Number(r["Сумма"] ?? 0), 0));

        const contractRef = isRef(sale["ДоговорКонтрагента_Key"])
          ? String(sale["ДоговорКонтрагента_Key"])
          : undefined;
        if (contractRef && !same(contractRef, payload["ДоговорПоставки_Key"])) {
          const contract = await conn.client
            .getEntity<ODataEntity>(
              `Catalog_ДоговорыКонтрагентов(guid'${guidOf(contractRef)}')${buildQuery({})}`,
            )
            .catch(() => undefined);
          payload["ДоговорПоставки_Key"] = guidOf(contractRef);
          if (contract) {
            payload["ДоговорПоставкиНомер"] = str(contract["НомерДоговора"]) || str(contract["Description"]);
            if (day(contract["ДатаДоговора"]) && !day(contract["ДатаДоговора"]).startsWith("0001"))
              payload["ДоговорПоставкиДата"] = contract["ДатаДоговора"];
          }
          warnings.push(
            "Договор поставки — из реализации (в образце был другой): проверьте условия поставки и оплаты.",
          );
        }
        for (const [key, value] of Object.entries(payload)) {
          if (key.startsWith("Товары") && Array.isArray(value)) payload[key] = [];
          else if (Array.isArray(value) && value.length)
            warnings.push("Проверьте таблицу «" + key + "» из образца для этой отгрузки.");
          if (key.startsWith("ЕстьТовары")) payload[key] = false;
        }
        Object.assign(payload, {
          Number: planned.number,
          Date: docDate(docDay),
          Статус: "Черновик",
          Состояние: "Сформирован",
          ТипСНТ: "Первичная",
          НомерСНТ: planned.short,
          Организация_Key: guidOf(org!),
          Контрагент_Key: guidOf(cp!),
          ДокументОснование: guidOf(basisRef),
          ДокументОснование_Type: `StandardODATA.${SALE}`,
          ДатаОтгрузкиТовара: `${shipmentDate ?? day(sale["Date"])}T00:00:00`,
          КурсВалюты: Number(sale["КурсВзаиморасчетов"] ?? 1) || 1,
          ТоварыВС: grouped.ТоварыВС,
          ...(grouped.ТоварыЭкспортныйКонтроль.length || "ТоварыЭкспортныйКонтроль" in payload
            ? {
                ТоварыЭкспортныйКонтроль: grouped.ТоварыЭкспортныйКонтроль,
                ЕстьТоварыЭК: !!grouped.ТоварыЭкспортныйКонтроль.length,
              }
            : {}),
          СуммаДокумента: total,
        });
        warnings.push(
          "Черновик не проведён и не отправлен: проверьте в 1С грузоотправителя/получателя, транспорт и вагон, " +
            "подпишите ЭЦП и отправьте в ИС ЭСФ из 1С.",
        );
        delete payload["Posted"]; // создаётся непроведённой
        const fitted = await fitToMetadata(conn, set, payload, warnings, new Set(["Состояние"]));
        const agreedBasis = basisFingerprint(sale, true);
        return conn.client.withImportClaim(
          identity,
          confirm,
          () =>
            createOrPreview(
              conn,
              set,
              fitted,
              confirm,
              [...checks.map((c) => "Проверено: " + c), ...warnings],
              {
                findExisting: async () => {
                  const [current, found] = await Promise.all([
                    getDoc(conn, SALE, basisRef, "Реализация"),
                    lookup(),
                  ]);
                  if (basisFingerprint(current, true) !== agreedBasis)
                    throw new InputError(
                      "Реализация изменилась после согласования. Сверьте строки, сумму и НДС.",
                    );
                  return found;
                },
              },
            ),
          identity,
          [],
          fitted,
          agreedBasis,
        );
      }),
  );
}
