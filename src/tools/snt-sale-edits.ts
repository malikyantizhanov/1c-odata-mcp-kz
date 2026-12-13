import { sameRef } from "../odata/guid.js";
import { buyerContract } from "./import-state.js";
import { z } from "zod";
import type { Connection } from "../context.js";
import { InputError } from "../errors.js";
import { cmp, odataGuid } from "../odata/query.js";
import type { ODataEntity as Row } from "../types/odata.js";
import { catalogField, SntForm } from "./snt-questions.js";
import { normalizeFields } from "./write-documents.js";
import { isWithoutVat, vatKey, vatPercent } from "./write-kz.js";

const numeric = z.number().finite();
export const saleChanges = z
  .object({
    fields: z
      .record(z.string(), z.union([z.string(), numeric, z.boolean(), z.null()]))
      .optional()
      .describe("Изменяемые опубликованные реквизиты шапки СНТ, включая адреса и транспорт"),
    consignee: z.string().min(1).optional(),
    contract: z.string().min(1).optional(),
    lines: z
      .array(
        z
          .object({
            line: numeric.int().positive().optional().describe("Номер исходной строки реализации, с 1"),
            item: z.string().min(1).optional(),
            quantity: numeric.positive().optional(),
            price: numeric.nonnegative().optional().describe("Цена за указанную единицу без НДС"),
            unit: z.string().min(1).optional(),
            factor: numeric.positive().optional(),
          })
          .strict(),
      )
      .min(1)
      .optional()
      .describe("Полный новый список товаров в порядке бухгалтера"),
  })
  .strict()
  .optional();
type Changes = NonNullable<z.infer<typeof saleChanges>>;
const str = (v: unknown) => String(v ?? "").trim();
const money = (v: number) => Math.round(v * 100) / 100;
const zero = "00000000-0000-0000-0000-000000000000";
const usable = (v: unknown) => !!str(v) && v !== zero;

// Системные атрибуты, результат расчёта и реквизиты связанных сторон проверяет построитель СНТ.
const managed =
  /^(?:Number$|Date$|Posted$|LineNumber$|Ref_Key$|DataVersion$|DeletionMark$|ДокументОснование|НомерСНТ|ВидОперации|ВидВвоза|Направление|ТипСНТ|Организация|Контрагент|Статус|Состояние|Подпис|ЭЦП|Идентификатор|Регистрац|Дата(?:Регистр|Отзыв|Подпис|Подтвержд)|Причина|Валют|КурсВалюты|Сумма|ЕстьТовары|Товары|Поставщик|Получатель|Грузоотправитель|Грузополучатель|ДоговорПоставки|СкладПолучатель)/;

export async function editSaleDraft(conn: Connection, source: Row, changes: Changes, form: SntForm) {
  const view = { ...source };
  const meta = (await conn.getMetadata()).entities.get("Document_СНТ");
  const fields = changes.fields ?? {};
  for (const key of Object.keys(fields)) {
    if (managed.test(key))
      throw new InputError(
        "Поле «" +
          key +
          "» связано с основанием, стороной или состоянием СНТ. Измените источник этого реквизита.",
      );
  }
  if (!meta) throw new InputError("Метаданные СНТ недоступны для проверки исправлений.");
  const header = normalizeFields(meta, fields, "Поправка к СНТ");
  for (const key of ["АдресДоставки", "АдресОтправки"]) if (key in header) view[key] = header[key];
  if (changes.consignee) {
    const card = await catalogField(
      conn,
      form,
      "Catalog_Контрагенты",
      "consignee",
      "Кто грузополучатель этой отгрузки?",
      undefined,
      false,
      undefined,
      changes.consignee,
    );
    if (card) {
      if (
        !sameRef(source.Грузополучатель_Key, card.Ref_Key) &&
        !sameRef(source.Грузополучатель, card.Ref_Key)
      ) {
        delete view.ГрузополучательНаименование;
        delete view.ГрузополучательИдентификатор;
      }
      Object.assign(view, {
        Грузополучатель_Key: card.Ref_Key,
        Грузополучатель_Type: "StandardODATA.Catalog_Контрагенты",
        АдресДоставки:
          header.АдресДоставки ??
          (sameRef(source.Грузополучатель_Key, card.Ref_Key) ? source.АдресДоставки : ""),
      });
    }
  }
  if (changes.contract) {
    const contract = await catalogField(
      conn,
      form,
      "Catalog_ДоговорыКонтрагентов",
      "saleContract",
      "Какой договор этого покупателя указать?",
      (r) => buyerContract(r, source.Контрагент_Key, source.Организация_Key),
      false,
      cmp("Owner_Key", "eq", odataGuid(str(source.Контрагент_Key))),
      changes.contract,
    );
    if (contract) view.ДоговорКонтрагента_Key = contract.Ref_Key;
  }
  if (changes.lines) {
    const original = source.Товары as Row[];
    const goods: Row[] = [];
    for (const [i, change] of changes.lines.entries()) {
      const key = "line." + (i + 1) + ".edit.";
      const title = "Строка " + (i + 1) + (change.item ? " «" + change.item + "»" : "") + ". ";
      let base = change.line ? original[change.line - 1] : undefined;
      if (change.line && !base) throw new InputError(title + "Такой строки в реализации нет.");
      if (base && Object.keys(change).length === 1) {
        goods.push(base);
        continue;
      }
      const product = await catalogField(
        conn,
        form,
        "Catalog_Номенклатура",
        key + "item",
        title + "Какой товар указать?",
        (r) => !r.Услуга,
        false,
        undefined,
        change.item || str(base?.Номенклатура_Key),
      );
      if (!product) continue;
      if (change.line && base?.Номенклатура_Key !== product.Ref_Key) base = undefined;
      if (!change.line) {
        const matches = original.filter((r) => sameRef(r.Номенклатура_Key, product.Ref_Key));
        if (matches.length > 1) {
          const picked = form.field(
            key + "source",
            title + "Из какой строки реализации взять цену и единицу?",
            matches.map((r) => String(original.indexOf(r) + 1)),
          );
          if (!picked) continue;
          base = original[Number(picked) - 1];
        } else base = matches[0];
      }
      const unit = change.unit
        ? await catalogField(
            conn,
            form,
            "Catalog_КлассификаторЕдиницИзмерения",
            key + "unit",
            title + "Какую единицу измерения указать?",
            undefined,
            false,
            undefined,
            change.unit,
          )
        : undefined;
      if (change.unit && !unit) continue;
      const baseUnit = usable(base?.ЕдиницаИзмерения_Key)
        ? base?.ЕдиницаИзмерения_Key
        : product.БазоваяЕдиницаИзмерения_Key;
      const unitRef = unit?.Ref_Key || baseUnit;
      const askNumber = (field: string, question: string, positive: boolean) => {
        const value = form.field(
          key + field,
          title + question,
          [],
          (s) => /^(?:\d+)(?:[,.]\d+)?$/.test(s) && (!positive || Number(s.replace(",", ".")) > 0),
        );
        return value ? Number(value.replace(",", ".")) : undefined;
      };
      const sameUnit = sameRef(unitRef, baseUnit);
      if (change.factor && change.factor !== 1 && sameRef(unitRef, product.БазоваяЕдиницаИзмерения_Key))
        throw new InputError(
          title + "Для базовой единицы коэффициент равен 1. Укажите упаковку или исправьте коэффициент.",
        );
      const factor =
        change.factor ??
        (sameUnit
          ? Number(base?.Коэффициент ?? 1)
          : sameRef(unitRef, product.БазоваяЕдиницаИзмерения_Key)
            ? 1
            : askNumber("factor", "Сколько базовых единиц в выбранной единице?", true));
      const qty =
        change.quantity ??
        (sameUnit && base
          ? Number(base.Количество)
          : askNumber("quantity", "Какое количество указать?", true));
      const net = Number(base?.Сумма) - (source.СуммаВключаетНДС ? Number(base?.СуммаНДС || 0) : 0);
      const price =
        change.price ??
        (base && Number(base.Количество) > 0 && factor
          ? ((net / Number(base.Количество)) * factor) / Number(base.Коэффициент ?? 1)
          : askNumber("price", "Какая цена за единицу без НДС?", false));
      if (!factor || !qty || price == null) continue;
      if (
        base &&
        sameUnit &&
        qty === Number(base.Количество) &&
        change.price == null &&
        factor === Number(base.Коэффициент ?? 1)
      ) {
        goods.push({ ...base, keepUnit: !!change.unit });
        continue;
      }
      const rate =
        source.УчитыватьНДС === false
          ? undefined
          : await catalogField(
              conn,
              form,
              "Catalog_СтавкиНДС",
              key + "vat",
              title + "Какая ставка НДС у строки?",
              undefined,
              false,
              undefined,
              str(base?.СтавкаНДС_Key || product.СтавкаНДС_Key),
            );
      if (source.УчитыватьНДС !== false && !rate) continue;
      const name = rate ? vatKey(str(rate.Description)) : "без ндс";
      if (!isWithoutVat(name) && !/^\d+(?:[.,]\d+)?%$/.test(name))
        throw new InputError(title + "Ставка НДС не определена.");
      const amount = money(price * qty),
        vat = money((amount * vatPercent(name)) / 100);
      goods.push({
        ...base,
        Номенклатура_Key: product.Ref_Key,
        ЕдиницаИзмерения_Key: unitRef,
        Коэффициент: factor,
        keepUnit: !!change.unit,
        Количество: qty,
        Цена: price,
        Сумма: source.СуммаВключаетНДС ? money(amount + vat) : amount,
        СуммаНДС: vat,
        СтавкаНДС_Key: rate?.Ref_Key,
        СтавкаНДСЧисло: vatPercent(name),
        БезНДС: isWithoutVat(name),
      });
    }
    view.Товары = goods;
    view.СуммаДокумента = money(
      goods.reduce(
        (sum, g) => sum + Number(g.Сумма) + (source.СуммаВключаетНДС ? 0 : Number(g.СуммаНДС || 0)),
        0,
      ),
    );
  }
  form.check();
  return { view, header };
}
