import type { Connection } from "../../context.js";
import { guidValue, EMPTY_GUID } from "../../odata/guid.js";
import { availableVatChoices, isSpecialNonRkVat, vatKey, type VatRateChoice } from "../../tools/write-kz.js";
import type { FieldPick } from "./candidates.js";
import { obj, type DocumentFields, type Row, type Issue } from "./document-fields.js";
import { keyOf } from "../normalize-workflow.js";
import { latestInvoiceVat, vatHistory } from "./vat-history.js";

export type RateOptions = Map<string, VatRateChoice[]>;
type InputLine = {
  rate?: string | undefined;
  selected?: string | undefined;
  item?: string | undefined;
  kind: "service" | "goods";
};
type Scope = {
  invoice?: boolean;
  organization: string | undefined;
  counterparty: string | undefined;
  currency: string | undefined;
  date: string;
};

/** A percentage accepted by the workflow is usable only when the selected publication can supply it. */
export async function prepareRates(
  conn: Connection,
  schema: DocumentFields,
  draft: Row,
  issues: Issue[],
): Promise<RateOptions | undefined> {
  if (!schema.workflow?.startsWith("quick-")) return;
  const cols = schema.tables.get("lines");
  const rate = cols?.find((b) => b.param.input === "vatRate");
  const ref = cols?.find((b) => b.param.input === "vatRateRef");
  if (!rate?.param.allowedValues) return;
  if (issues.length) {
    rate.param.allowedValues = [];
    return;
  }
  const choices = await availableVatChoices(conn, rate.param.allowedValues).catch(
    () => new Map<string, VatRateChoice[]>(),
  );
  rate.param.allowedValues = rate.param.allowedValues.filter((k) => choices.get(k)?.length);
  if (!rate.param.allowedValues.length)
    rate.param.hint = "В справочнике этой базы нет подтверждённых ставок. Сверьте режим НДС.";
  if (ref) {
    ref.param.label = "Запись ставки НДС";
    ref.param.dependsOn = ["vatRate"];
    ref.param.hint = "При нескольких одинаковых ставках выберите проверенную ссылку конкретной строки.";
  }
  for (const group of ["lines", "rows", "items"]) {
    const submitted = draft[group];
    if (!Array.isArray(submitted)) continue;
    for (const [i, value] of submitted.entries()) {
      const line = obj(value);
      const pct = Object.keys(line).find(
        (k) => !k.endsWith("_Key") && ["vatrate", "ставкандс"].includes(keyOf(k)),
      );
      const rawRef = line.vatRateRef ?? line.СтавкаНДС_Key;
      const code = pct ? String(line[pct]) : undefined;
      const bad = (key: string, message: string) =>
        issues.push({ path: "/draft/" + group + "/" + i + "/" + key, code: "unverified_rate", message });
      if (code !== undefined && !choices.get(code)?.length)
        bad(pct!, "Ставку НДС не удалось подтвердить в справочнике этой базы.");
      if (rawRef !== undefined) {
        const id = guidValue(rawRef);
        const hits = [...choices].filter(
          ([k, opts]) => (!code || k === code) && opts.some((c) => c.guid === id),
        );
        if (!id || id === EMPTY_GUID || hits.length !== 1) {
          bad("vatRateRef", "Проверьте, что ссылка относится к действующей записи с указанной ставкой НДС.");
          continue;
        }
        // Only the typed copy produced by checkDraft can be modified here.
        line.vatRateRef = id;
        line.vatRate = hits[0]![0];
        delete line.СтавкаНДС_Key;
      }
    }
  }
  return choices;
}

/** Never choose between multiple live catalog records by order or a global frequency. */
export async function lineRatePicks(conn: Connection, scope: Scope, rows: InputLine[], choices: RateOptions) {
  const groups = rows.map((row) => choices.get(row.rate ?? "16%") ?? []);
  const { organization, counterparty, currency, date } = scope;
  const eligible = rows.map((r, i) => ({
    item: r.item ?? "",
    kind: r.kind,
    candidates: r.selected ? [] : groups[i]!.map((c) => c.guid),
  }));
  const ambiguous = groups.find(
    (group, i) => !rows[i]?.selected && group.length > 1 && vatKey(group[0]!.name) === "16%",
  );
  const recent =
    scope.invoice && organization && ambiguous
      ? await latestInvoiceVat(
          conn,
          organization,
          date,
          ambiguous.map((c) => c.guid),
        ).catch(() => undefined)
      : undefined;
  const history =
    !recent &&
    organization &&
    counterparty &&
    currency &&
    eligible.some((x) => x.item && x.candidates.length > 1)
      ? await vatHistory(conn, { organization, counterparty, currency, date, lines: eligible }).catch(
          () => [],
        )
      : [];
  return rows.map((row, i): FieldPick => {
    const options = groups[i]!;
    const seen = history[i];
    // Спецрежим историей не подставляется (только прямое указание или явная ссылка): дубли — на уточнение.
    const historic =
      !row.selected && seen?.complete ? options.find((o) => o.guid === guidValue(seen.confirmed)) : undefined;
    const latest = options.find((c) => c.guid === recent);
    const preferred =
      row.selected ??
      latest?.guid ??
      (historic && !isSpecialNonRkVat(historic.name) ? seen!.confirmed : undefined);
    const chosen = preferred
      ? options.find((o) => o.guid === guidValue(preferred))
      : options.length === 1
        ? options[0]
        : undefined;
    const hits = options
      .map((c) => {
        const count = seen?.counts[c.guid] ?? 0;
        return {
          guid: c.guid,
          name: c.name + (count ? " · совпадений в реализациях " + count : ""),
          ...(c.code ? { code: c.code } : {}),
          score: count,
        };
      })
      .sort((a, b) => b.score - a.score);
    if (!chosen)
      return {
        status: hits.length ? "choose" : "not_found",
        candidates: hits,
        note: hits.length
          ? "Найдено несколько записей одной ставки НДС. Уточните код записи."
          : "Нет проверенной записи для ставки НДС.",
      };
    return {
      status: "found",
      guid: chosen.guid,
      name: chosen.name,
      candidates: hits,
      ...(options.length > 1 && !row.selected
        ? {
            note: latest
              ? "Ставка выбрана по последнему счёту организации с НДС 16%."
              : "Ставка " +
                vatKey(chosen.name) +
                " выбрана по согласующимся проведённым реализациям этой позиции.",
          }
        : {}),
    };
  });
}
