import { KZ_VAT_RATES, vatKey } from "./write-kz.js";

/**
 * Ссылки из читаемого ответа — обратно во вход любого инструмента как есть: объект {guid, name, type?} → guid,
 * КНП {code, name} → код. Интеграция берёт поле из ответа чтения и передаёт его в запись, не выковыривая guid.
 *
 * create_document / update_document разбирают такие объекты в fields/tables сами (там нужен type у составного поля) —
 * у них разворачиваются только строковые параметры верхнего уровня (OWN_SCALARS).
 */

const OWN = new Set(["write.document.create_document", "write.document.update_document"]);
const REF_KEYS = new Set(["guid", "name", "code", "type"]);
const KNP_KEY = /^(knp|КодНазначенияПлатежа|paymentPurposeCode|purposeCode)$/i;

function isRefObject(v: Record<string, unknown>): boolean {
  const keys = Object.keys(v);
  return keys.length > 0 && keys.every((k) => REF_KEYS.has(k)) && typeof v["guid"] === "string";
}

function unwrap(v: unknown, key: string): unknown {
  if (Array.isArray(v)) return v.map((x) => unwrap(x, key));
  if (!v || typeof v !== "object") return v;
  const o = v as Record<string, unknown>;
  if (isRefObject(o)) return o["guid"];
  if (KNP_KEY.test(key) && typeof o["code"] === "string" && Object.keys(o).every((k) => REF_KEYS.has(k)))
    return o["code"];
  return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, unwrap(x, k)]));
}

/** Параметры create/update_document, которые схема ждёт строкой: ссылку из ответа чтения разворачиваем и тут
 * (прод 07.12: organization={guid} — предпросмотр падал «expected string, received object», кнопка неактивна).
 * fields/tables не трогаем — там нужен type составного поля. */
const OWN_SCALARS = new Set(["organization", "database", "ref", "sampleRef", "entitySet", "sampleEntitySet"]);

export function unwrapRefs(toolName: string, args: unknown): unknown {
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  if (OWN.has(toolName)) {
    const o = args as Record<string, unknown>;
    let changed = false;
    const out: Record<string, unknown> = { ...o };
    for (const key of OWN_SCALARS) {
      const v = o[key];
      if (v && typeof v === "object" && !Array.isArray(v) && isRefObject(v as Record<string, unknown>)) {
        out[key] = (v as Record<string, unknown>)["guid"];
        changed = true;
      }
    }
    return changed ? out : args;
  }
  const input = unwrap(args, "") as Record<string, unknown>;
  // Старые клиенты передают «БезНДС» и «НДС0». Принимаем только
  // эквивалентные ставки из действующей схемы казахстанского счёта.
  if (toolName === "write.sales.create_invoice" && Array.isArray(input.lines)) {
    for (const row of input.lines) {
      const rate = row?.vatRate;
      if (typeof rate === "string" && /^(?:БезНДС|НДС(?:0|5|10|12|16))$/iu.test(rate)) {
        row.vatRate = KZ_VAT_RATES.find((candidate) => vatKey(candidate) === vatKey(rate)) ?? rate;
      }
    }
  }
  return input;
}
