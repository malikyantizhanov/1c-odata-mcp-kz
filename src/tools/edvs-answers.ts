import {
  buildEdvs,
  carriesBatch,
  ref,
  rows,
  str,
  type OriginChoice,
  type Plan,
  type Snapshot,
} from "./edvs-plan.js";

export const replacementName = (value: string) =>
  value.replace(/^(?:заменить на|замена на|вместо этой детали взять|номенклатура)\s+/iu, "").trim();
function fiscalCode(value: string) {
  return value.match(/^(?:(?:код\s+)?ТН\s*ВЭД\s*[:№—-]?\s*)?(\d{10})$/iu)?.[1] ?? value;
}
export function goodsAnswer(value: string) {
  return (
    value.match(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i)?.[0]?.toLowerCase() ??
    value.match(/^(?:код\s+)?(?:ГСВС\s*[:№—-]?\s*)?(\d[\d.]*-\d{10})$/iu)?.[1] ??
    value.trim()
  );
}
type Answers = Record<string, string>;
type Option = OriginChoice["options"][number];
const option = (value: string, label = value): Option => ({ value, label, hint: "", recommended: false });
export const validTn = (value: string) => /^\d{10}$/.test(value);
const positive = (value: string) =>
  /^\d+(?:[.,]\d{1,6})?$/.test(value) ? Number(value.replace(",", ".")) : 0;

const fieldFor = (type: string, id: string) => "edvs_" + type + "_" + id;
type Ask = (field: string, question: string, options?: Option[]) => void;
type UpdateDirectory = (sku: string, name: string, field: string, value: string | boolean) => void;

function resolveStock(d: Snapshot, answers: Answers, ask: Ask, directory: UpdateDirectory) {
  const notes: string[] = [];
  const productKey = str(d.kit.Номенклатура_Key);
  const replacements = new Set<string>();
  for (const part of rows(d.kit.Комплектующие)) {
    const sku = ref(part.Номенклатура_Key),
      unit = ref(part.ЕдиницаИзмерения_Key),
      group = sku + "_" + unit;
    if (replacements.has(group)) continue;
    replacements.add(group);
    const parts = rows(d.kit.Комплектующие).filter(
      (r) => r.Номенклатура_Key === sku && r.ЕдиницаИзмерения_Key === unit,
    );
    const needed = parts.reduce((n, r) => n + Number(r.Количество), 0);
    const stock = d.balances.filter(
      (b) =>
        b.Номенклатура === sku &&
        b.Склад_Key === d.sender.СкладОтправитель_Key &&
        b.Организация_Key === d.kit.Организация_Key,
    );
    const byUnit = new Map<string, number>();
    for (const b of stock)
      if (Number(b.КоличествоBalance) > 0)
        byUnit.set(
          str(b.ЕдиницаИзмерения_Key),
          (byUnit.get(str(b.ЕдиницаИзмерения_Key)) ?? 0) + Number(b.КоличествоBalance),
        );
    const avail = byUnit.get(unit) ?? 0,
      item = d.items[sku] ?? {},
      name = str(item.Description) || sku;
    const receipts = d.postings.filter(
      (p) => p.Active !== false && p.ExtDimensionDr1 === productKey && p.ExtDimensionCr1 === sku,
    );
    if (
      !receipts.length ||
      Math.abs(receipts.reduce((n, p) => n + Number(p.КоличествоCr), 0) - needed) > 0.000001
    ) {
      const field = fieldFor("cost", group),
        answer = str(answers[field]).replace(",", ".");
      if (/^\d+(?:\.\d{1,2})?$/.test(answer) && Number.isSafeInteger(Math.round(Number(answer) * 100))) {
        d.postings = d.postings.filter((p) => !receipts.includes(p));
        d.postings.push({
          ExtDimensionDr1: productKey,
          ExtDimensionCr1: sku,
          КоличествоCr: needed,
          Сумма: Number(answer),
        });
        notes.push(name + " — согласованная бухгалтером стоимость " + answer + " ₸ за " + needed + " ед.");
      } else {
        const sum = receipts.reduce((n, r) => n + Number(r.Сумма), 0);
        ask(
          field,
          name +
            " — проводки не подтверждают стоимость " +
            needed +
            " единиц. Укажите сумму расхода этой позиции в ЭДВС.",
          receipts.length && Number.isFinite(sum) ? [option(String(sum), "Сумма проводок " + sum)] : [],
        );
      }
    }
    if (avail >= needed) continue;
    const tracking = fieldFor("tracking", sku),
      request = str(answers[tracking]);
    if (!stock.some(carriesBatch) && !byUnit.size && item.ПризнакУчетаНаВиртуальномСкладе !== true) {
      if (
        item.ПризнакУчетаНаВиртуальномСкладе === false ||
        /^(?:да[, ]+)?(?:без партии|без партий|нет|не учитывается|false|да|подтверждаю(?: расход без партии)?)$/iu.test(
          request,
        )
      ) {
        if (request) directory(sku, name, "ПризнакУчетаНаВиртуальномСкладе", false);
        continue;
      }
      if (request !== "замена") {
        ask(
          tracking,
          name + " — подтвердите, что позиция не учитывается по партиям на ВС, или укажите замену.",
          [option("без партии", "Подтверждаю расход без партии"), option("замена", "Выбрать замену")],
        );
        continue;
      }
    }
    const field = fieldFor("stock", group),
      amount = fieldFor("quantity", group);
    const answer = replacementName(str(answers[field]));
    const unitAnswer = answer.match(/^(?:в\s+)?(?:единиц[ае]|код(?: единицы)?)\s*[:№]?\s*(\d+)$/iu)?.[1];
    const sameUnitLabel = Object.keys(d.unitCodes).filter(
      (u) => byUnit.has(u) && d.unitCodes[u] === (unitAnswer ?? answer),
    );
    const chosenByRef = byUnit.has(answer.toLowerCase()) ? answer.toLowerCase() : "";
    const candidateItems = Object.entries(d.items).filter(
      ([id, r]) =>
        answer &&
        !r.DeletionMark &&
        id !== sku &&
        (id === answer.toLowerCase() || str(r.Description).toLowerCase() === answer.toLowerCase()),
    );
    if (candidateItems.length > 1) {
      ask(
        field,
        name + " — выберите номенклатуру замены.",
        candidateItems.map(([id, r]) => option(id, str(r.Description) + " " + str(r.Code))),
      );
      continue;
    }
    const substitute = candidateItems[0]?.[0],
      unitField = fieldFor("replacementUnit", group);
    if (substitute) {
      byUnit.clear();
      for (const b of d.balances.filter(
        (b) =>
          b.Номенклатура === substitute &&
          b.Организация_Key === d.kit.Организация_Key &&
          b.Склад_Key === d.sender.СкладОтправитель_Key &&
          Number(b.КоличествоBalance) > 0,
      )) {
        const u = str(b.ЕдиницаИзмерения_Key);
        byUnit.set(u, (byUnit.get(u) ?? 0) + Number(b.КоличествоBalance));
      }
      if (!byUnit.size) {
        ask(
          field,
          "У предложенной замены нет подтверждённого остатка на ВС. Укажите другую номенклатуру по названию или ссылке.",
        );
        continue;
      }
    }
    const chosen = substitute
      ? byUnit.size === 1
        ? [...byUnit.keys()][0]!
        : str(answers[unitField])
      : chosenByRef ||
        (sameUnitLabel.length === 1 && (unitAnswer || !positive(answer) || !byUnit.has(unit))
          ? sameUnitLabel[0]!
          : unit);
    if (substitute && !byUnit.has(chosen)) {
      ask(
        unitField,
        "В какой единице списать «" + str(d.items[substitute]?.Description) + "»?",
        [...byUnit].map(([u, n]) => option(u, (d.unitCodes[u] || u) + ", остаток " + n)),
      );
      continue;
    }
    const alternative = !!substitute || chosen !== unit;
    const count = positive(str(answers[amount]) || (!alternative ? answer : ""));
    if (!count || count > (byUnit.get(chosen) ?? 0) || (!alternative && count > needed)) {
      const unitName = (u: string) => d.unitCodes[u] || u;
      if (substitute || chosenByRef || alternative)
        ask(
          amount,
          (substitute ? str(d.items[substitute]?.Description) : name) +
            " — сколько списать в единице " +
            unitName(chosen) +
            " вместо " +
            needed +
            " в исходной единице? Доступно " +
            byUnit.get(chosen) +
            ".",
          [option(String(byUnit.get(chosen)), "Списать " + byUnit.get(chosen) + " в выбранной единице")],
        );
      else
        ask(
          field,
          name +
            " — нужно " +
            needed +
            ", в единице комплектации доступно " +
            avail +
            ". Выберите единицу, введите доступное количество или укажите название либо ссылку на номенклатуру замены.",
          [...byUnit].map(([u, q]) =>
            u === unit
              ? option(
                  String(Math.min(q, needed)),
                  "Списать имеющиеся " + Math.min(q, needed) + " в единице " + unitName(u),
                )
              : option(u, "Единица " + unitName(u) + ", остаток " + q),
          ),
        );
      continue;
    }
    notes.push(
      name +
        " — вместо " +
        needed +
        " " +
        (d.unitCodes[unit] || unit) +
        " согласовано " +
        count +
        " " +
        (d.unitCodes[chosen] || chosen) +
        (substitute ? " · " + str(d.items[substitute]?.Description) : "") +
        ".",
    );
    d.kit.Комплектующие = rows(d.kit.Комплектующие).filter((r) => !parts.includes(r));
    rows(d.kit.Комплектующие).push({
      ...part,
      Номенклатура_Key: substitute || sku,
      ЕдиницаИзмерения_Key: chosen,
      Количество: count,
    });
    const postings = d.postings.filter(
      (p) => p.Active !== false && p.ExtDimensionDr1 === productKey && p.ExtDimensionCr1 === sku,
    );
    const total = postings.reduce((n, p) => n + Number(p.Сумма), 0);
    if (
      !postings.length ||
      Math.abs(postings.reduce((n, p) => n + Number(p.КоличествоCr), 0) - needed) > 0.000001
    )
      continue;
    d.postings = d.postings.filter((p) => !postings.includes(p));
    d.postings.push({
      ...postings[0],
      ExtDimensionCr1: substitute || sku,
      КоличествоCr: count,
      Сумма: Math.round(100 * total * (alternative ? 1 : count / needed)) / 100,
    });
  }
  return notes;
}

export function resolveEdvsFields(
  original: Snapshot,
  answers: Answers = {},
  directoryGoods = original.goodsCodes,
  catalogItems = original.items,
) {
  const initial = buildEdvs(original);
  if (!initial.problems.length && !Object.keys(answers).length)
    return {
      snapshot: original,
      result: initial,
      questions: [] as OriginChoice[],
      notes: [] as string[],
      catalogChanges: [] as NonNullable<Plan["catalogChanges"]>,
    };
  // Не меняем прочитанную карточку 1С. Все подстановки относятся к этому предложению бухгалтеру.
  const d: Snapshot = {
    ...original,
    kit: { ...original.kit, Комплектующие: rows(original.kit.Комплектующие).map((r) => ({ ...r })) },
    sender: { ...original.sender },
    items: Object.fromEntries(Object.entries(original.items).map(([k, v]) => [k, { ...v }])),
    unitCodes: { ...original.unitCodes },
    postings: original.postings.map((p) => ({ ...p })),
  };
  const questions: OriginChoice[] = [];
  const catalogChanges: NonNullable<Plan["catalogChanges"]> = [];
  const ask = (field: string, question: string, options: Option[] = []) => {
    if (!questions.some((q) => q.field === field))
      questions.push({ field, question, options, allow_custom: true });
  };
  const doc = initial.plan.document;
  const product = rows(doc.Товары)[0]!;
  const productKey = str(product.Товар);
  const productName = str(product.ТоварНаименование) || "изделие комплектации № " + str(d.kit.Number);
  answers = { ...answers };
  for (const [k, v] of Object.entries(answers)) {
    if (k.startsWith("edvs_missing_")) {
      const kind = k.slice("edvs_missing_".length);
      answers[
        kind === "country"
          ? "edvs_country"
          : "edvs_" + kind + "_" + (kind === "unit" ? ref(product.ЕдиницаИзмерения_Key) : productKey)
      ] ??= v;
    } else if (k.startsWith("edvs_position_")) {
      const name = k.slice("edvs_position_".length);
      const matches = rows(original.kit.Комплектующие).filter((r) =>
        [r.Номенклатура_Key, original.items[str(r.Номенклатура_Key)]?.Description].includes(name),
      );
      if (matches.length === 1) {
        const part = matches[0]!;
        const trackingKey = "edvs_tracking_" + part.Номенклатура_Key;
        if (/без парти|не учитывается/iu.test(v)) answers[trackingKey] = "без партии";
        else {
          answers[trackingKey] = "замена";
          answers["edvs_stock_" + part.Номенклатура_Key + "_" + part.ЕдиницаИзмерения_Key] = v;
        }
      }
    }
  }
  const canWrite = (sku: string, field: string, value?: string | boolean) => {
    const master = catalogItems[sku];
    return (
      master &&
      Object.hasOwn(master, field) &&
      (!ref(master[field]) || master[field] === value) &&
      (master.DataVersion || master["odata.etag"] || master["@odata.etag"])
    );
  };
  const directory = (sku: string, name: string, field: string, value: string | boolean) => {
    if (canWrite(sku, field, value)) catalogChanges.push({ item: sku, name, field, value });
    (d.items[sku] ??= {})[field] = value;
  };
  const history = d.history.flatMap((h) => [...rows(h.Товары), ...rows(h.ИсходныеТовары)]);
  const lineFields = (line: Record<string, unknown>, isProduct: boolean) => {
    const sku = str(line.Товар),
      unit = ref(line.ЕдиницаИзмерения_Key);
    const name = str(line.ТоварНаименование) || (isProduct ? productName : sku);
    const prior = history.filter((r) => r.Товар === sku);
    const textField = (type: string, key: string, label: string) => {
      const field = fieldFor(type, sku),
        value = type === "tn" ? fiscalCode(str(answers[field])) : str(answers[field]);
      if (line[key] && !value) return;
      if (value && (type !== "tn" || validTn(value)) && (!line[key] || str(line[key]) === value)) {
        if (type === "tn") directory(sku, name, "КодТНВЭД", value);
        else (d.items[sku] ??= {}).Description = value;
      } else {
        const suggestions = [
          ...new Set(prior.map((r) => str(r[key])).filter((v) => v && (type !== "tn" || validTn(v)))),
        ];
        ask(
          field,
          name +
            " — укажите " +
            label +
            (type === "tn" && canWrite(sku, "КодТНВЭД") ? " для карточки номенклатуры и ЭДВС" : " для ЭДВС") +
            ".",
          suggestions.map((v) => option(v)),
        );
      }
    };
    textField("name", "ТоварНаименование", "наименование");
    if (isProduct) textField("tn", "КодТНВЭД", "десятизначный код ТН ВЭД");
    const unitField = fieldFor("unit", unit);
    if (unit && !line.ЕдиницаИзмеренияКод && (isProduct || ref(line.ИсточникПроисхождения_Key))) {
      const value = str(answers[unitField]);
      if (/^\d{2,4}$/.test(value)) d.unitCodes[unit] = value;
      else
        ask(
          unitField,
          name + " — укажите код единицы измерения этой позиции.",
          [
            ...new Set(
              prior
                .filter((r) => r.ЕдиницаИзмерения_Key === unit)
                .map((r) => str(r.ЕдиницаИзмеренияКод))
                .filter(Boolean),
            ),
          ].map((v) => option(v)),
        );
    }
    const country = ref(line.СтранаПроисхожденияТовара_Key);
    if (!isProduct && country && !line.СтранаПроисхожденияТовараКод) {
      const key = fieldFor("originCountry", country),
        answer = str(answers[key]).toUpperCase();
      if (/^[A-Z]{2}$/.test(answer)) d.countryCodes = { ...d.countryCodes, [country]: answer };
      else
        ask(
          key,
          name + " — укажите двухбуквенный код страны для подтверждённого источника партии.",
          [
            ...new Set(
              prior
                .filter((r) => r.СтранаПроисхожденияТовара_Key === country)
                .map((r) => str(r.СтранаПроисхожденияТовараКод))
                .filter(Boolean),
            ),
          ].map((v) => option(v)),
        );
    }
    const knownGoods = ref(line.ГСВС_Key);
    if (knownGoods && !line.СоставнойКодГСВС) {
      const field = fieldFor("goodsCode", knownGoods);
      const value = str(answers[field]),
        actual = directoryGoods[knownGoods];
      if (value && (actual ? value === actual || value === knownGoods : /^\d[\d.]*-\d{10}$/.test(value)))
        d.goodsCodes = { ...d.goodsCodes, [knownGoods]: actual || value };
      else
        ask(
          field,
          name + " — укажите составной код ГСВС для партии с этой ссылкой ГСВС.",
          actual ? [option(actual)] : [],
        );
      return;
    }
    const gsField = fieldFor("goods", sku),
      answer = str(answers[gsField]);
    if ((isProduct || ref(line.ГСВС_Key)) && (!ref(line.ГСВС_Key) || !line.СоставнойКодГСВС || answer)) {
      const candidates = Object.entries(directoryGoods).filter(([, code]) => code);
      const value = goodsAnswer(answer);
      const match = candidates.filter(([id, code]) => value && (value === id || value === code));
      if (match.length === 1 && (!line.СоставнойКодГСВС || match[0]![0] === ref(line.ГСВС_Key))) {
        directory(sku, name, "ГСВС_Key", match[0]![0]);
        d.goodsCodes = { ...d.goodsCodes, [match[0]![0]]: match[0]![1] };
      } else {
        const relevant = new Set([
          ref(line.ГСВС_Key),
          ...prior.map((r) => ref(r.ГСВС_Key)),
          ...Object.values(d.sources)
            .filter((s) => s.Номенклатура === sku)
            .map((s) => ref(s.ГСВС_Key)),
        ]);
        ask(
          gsField,
          name + " — выберите код ГСВС или введите составной код либо ссылку на запись справочника 1С.",
          candidates
            .filter(
              ([id, code]) => relevant.has(id) || (line.КодТНВЭД && code.endsWith("-" + str(line.КодТНВЭД))),
            )
            .slice(0, 5)
            .map(([id, code]) => option(id, code)),
        );
      }
    }
  };
  lineFields(product, true);
  for (const line of rows(doc.ИсходныеТовары)) lineFields(line, false);
  if (!d.kz) {
    const value = str(answers.edvs_country);
    const candidates = Object.entries(d.countryCodes).filter(([, code]) => code === "KZ");
    const found = candidates.find(([id, code]) => id === value || code === value.toUpperCase());
    if (found) d.kz = found[0];
    else
      ask(
        "edvs_country",
        "Укажите запись Казахстана в классификаторе стран 1С для изделия «" + productName + "».",
        candidates.map(([id]) => option(id, "Казахстан")),
      );
  }
  for (const [field, label] of Object.entries({
    ОтправительАдрес: "адрес отправителя",
    ОтправительНаименование: "наименование отправителя",
    ОтправительИдентификатор: "идентификатор отправителя",
    СкладОтправительНаименование: "наименование виртуального склада",
    СкладОтправительИдентификатор: "идентификатор виртуального склада",
  })) {
    if (str(d.sender[field]) && !(field === "СкладОтправительИдентификатор" && !Number(d.sender[field])))
      continue;
    const id = "edvs_sender_" + field,
      value = str(answers[id]);
    const options = [...new Set(d.history.map((h) => str(h[field])).filter(Boolean))]
      .slice(0, 4)
      .map((v) => option(v));
    if (!value || (field.endsWith("Идентификатор") && !/^\d+$/.test(value)))
      ask(id, "Укажите " + label + " для этого ЭДВС.", options);
    else {
      d.sender[field] = field === "СкладОтправительИдентификатор" ? Number(value) : value;
      if (field.startsWith("Отправитель")) d.sender[field.replace("Отправитель", "Получатель")] = value;
    }
  }
  const notes = resolveStock(d, answers, ask, directory);
  const allocated = buildEdvs(d);
  if (allocated.problems.length && Object.keys(answers).length) {
    for (const row of rows(allocated.plan.document.ИсходныеТовары)) lineFields(row, false);
  }
  return {
    snapshot: d,
    notes,
    result: allocated.problems.length && Object.keys(answers).length ? buildEdvs(d) : allocated,
    questions,
    catalogChanges: [...new Map(catalogChanges.map((c) => [c.item + "/" + c.field, c])).values()],
  };
}
