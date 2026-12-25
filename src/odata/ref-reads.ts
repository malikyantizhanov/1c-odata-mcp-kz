import type { ODataEntity } from "../types/odata.js";
import { buildQuery, odataGuid, orTree, packTerms } from "./query.js";
import { cardRows } from "./tabular.js";

/**
 * Карточки справочников по ссылке внутри одного вызова: чтения одного справочника, пришедшие вместе, уходят в 1С
 * одним запросом «Ref_Key eq … or …», а прочитанная карточка второй раз не запрашивается.
 *
 * Код проверок читает карточку там, где она нужна: организацию, договор, счёт — у каждого документа по одной. Для
 * списка из ста документов это сотни запросов по одной строке (24.12.2026: 809 запросов на 104 платежа). Здесь меняется
 * только доставка: ответ тот же, что у отдельного запроса. Отказ пачки (например, у справочника нет реквизита) не
 * распространяется на соседей: каждый читает свою карточку сам и получает свою ошибку 1С.
 */

/** Чтение карточек по ссылке: путь с ключом (single) либо список с отбором только по Ref_Key. */
interface Point {
  set: string;
  refs: string[];
  single: boolean;
  select?: string[];
  top?: number;
}

type Read<T> = () => Promise<T>;
type Page = { value?: ODataEntity[] };
type Fetch = (path: string) => Promise<Page>;
type Slot = <T>(run: Read<T>) => Promise<T>;

interface Waiter {
  point: Point;
  run: Read<unknown>;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
}

interface Card {
  /** Прочитанные реквизиты; undefined — карточка целиком. */
  fields?: Set<string>;
  row?: ODataEntity;
}

const SET = String.raw`(?:Catalog|ChartOfAccounts|ChartOfCharacteristicTypes)_[\p{L}\p{N}_]+`;
const GUID = String.raw`guid'([0-9a-fA-F-]{36})'`;
const TARGET = new RegExp(`^(${SET})(?:\\(${GUID}\\))?$`, "u");
const TERM = new RegExp(`Ref_Key eq ${GUID}`, "g");
/** Соседние проверки доходят до одного и того же чтения не в один миг. */
const GATHER_MS = 20;

export function pointOf(path: string): Point | undefined {
  // Карточка целиком запрашивается и вовсе без параметров: «Catalog_…(guid'…')».
  const at = path.indexOf("?") < 0 ? path.length : path.indexOf("?");
  try {
    const target = TARGET.exec(decodeURIComponent(path.slice(0, at)));
    if (!target) return undefined;
    const point: Point = { set: target[1]!, refs: [], single: target[2] !== undefined };
    let filter = "";
    for (const part of path
      .slice(at + 1)
      .split("&")
      .filter(Boolean)) {
      const eq = part.indexOf("=");
      const name = part.slice(0, eq);
      const value = decodeURIComponent(part.slice(eq + 1));
      if (name === "$format" && value === "json") continue;
      if (name === "$select") point.select = value.split(",");
      else if (name === "$filter") filter = value;
      else if (name === "$top") point.top = Number(value);
      else if (name !== "$skip" || value !== "0") return undefined;
    }
    if (point.single) {
      if (filter) return undefined;
      point.refs = [target[2]!.toLowerCase()];
      return point;
    }
    const refs = [...filter.matchAll(TERM)].map((m) => m[1]!.toLowerCase());
    if (!refs.length || /[^()\s]/.test(filter.replace(TERM, "").replace(/ or /g, ""))) return undefined;
    point.refs = [...new Set(refs)];
    return point;
  } catch {
    return undefined;
  }
}

export class RefReads {
  private readonly known = new Map<string, Card>();
  private readonly waiting = new Map<string, Waiter[]>();

  constructor(private readonly slot: Slot) {}

  read<T>(point: Point, run: Read<T>, fetch: Fetch): Promise<T> {
    if (this.has(point)) return this.answer(point, run) as Promise<T>;
    return new Promise<T>((resolve, reject) => {
      const key = `${point.set}|${point.select ? "" : "*"}`;
      const waiter = { point, run, resolve: resolve as (value: unknown) => void, reject };
      const batch = this.waiting.get(key);
      if (batch) return void batch.push(waiter);
      this.waiting.set(key, [waiter]);
      setTimeout(() => {
        // Пока свободного места в очереди нет, к пачке присоединяются следующие.
        void this.slot(async () => {
          const members = this.waiting.get(key)!;
          this.waiting.delete(key);
          await this.load(members, fetch);
        });
      }, GATHER_MS);
    });
  }

  private async load(members: Waiter[], fetch: Fetch): Promise<void> {
    if (members.length === 1) {
      const [only] = members as [Waiter];
      await only.run().then((value) => {
        this.remember(only.point, value);
        only.resolve(value);
      }, only.reject);
      return;
    }
    const { set, select } = members[0]!.point;
    const refs = [...new Set(members.flatMap((m) => m.point.refs))];
    const fields = select && [...new Set(["Ref_Key", ...members.flatMap((m) => m.point.select!)])];
    try {
      const terms = refs.map((ref) => `Ref_Key eq ${odataGuid(ref)}`);
      const rest = set + buildQuery({ select: fields, top: terms.length });
      const pages = await Promise.all(
        packTerms(terms, rest).map((part) =>
          fetch(set + buildQuery({ select: fields, filter: orTree(part), top: part.length })),
        ),
      );
      const rows = new Map(
        pages.flatMap((p) => p.value ?? []).map((row) => [String(row.Ref_Key).toLowerCase(), row]),
      );
      for (const ref of refs) {
        const row = rows.get(ref);
        this.keep(set, ref, fields, row && cardRows(row));
      }
    } catch {
      for (const m of members) void this.slot(m.run).then(m.resolve, m.reject);
      return;
    }
    for (const m of members) void this.answer(m.point, m.run).then(m.resolve, m.reject);
  }

  private keep(set: string, ref: string, fields: string[] | undefined, row: ODataEntity | undefined): void {
    const key = `${set}|${ref}`;
    const old = this.known.get(key);
    const merged = old?.row && row ? { ...old.row, ...row } : row;
    // Целиком известна и карточка, которой нет: перечитывать её ради других реквизитов незачем.
    const all = !fields || !row || (old && !old.fields && old.row);
    this.known.set(key, {
      row: merged,
      fields: all ? undefined : new Set([...(old?.fields ?? []), ...fields!]),
    });
  }

  private remember(point: Point, value: unknown): void {
    if (point.select && !point.select.includes("Ref_Key") && !point.single) return;
    if (point.single) return this.keep(point.set, point.refs[0]!, point.select, value as ODataEntity);
    const rows = (value as Page).value ?? [];
    if (point.top !== undefined && point.top < point.refs.length) return;
    for (const ref of point.refs)
      this.keep(
        point.set,
        ref,
        point.select,
        rows.find((r) => String(r.Ref_Key).toLowerCase() === ref),
      );
  }

  private has(point: Point): boolean {
    return point.refs.every((ref) => {
      const card = this.known.get(`${point.set}|${ref}`);
      if (!card) return false;
      return !card.fields || Boolean(point.select?.every((f) => card.fields!.has(f)));
    });
  }

  private async answer(point: Point, run: Read<unknown>): Promise<unknown> {
    const rows = point.refs
      .map((ref) => this.known.get(`${point.set}|${ref}`)?.row)
      .filter((row): row is ODataEntity => row !== undefined)
      .map((row) =>
        point.select
          ? (Object.fromEntries(point.select.filter((f) => f in row).map((f) => [f, row[f]])) as ODataEntity)
          : row,
      );
    if (!point.single) return { value: point.top === undefined ? rows : rows.slice(0, point.top) };
    // Карточки нет: ошибку «не найдено» пусть назовёт сама 1С.
    return rows[0] ?? (await this.slot(run));
  }
}
