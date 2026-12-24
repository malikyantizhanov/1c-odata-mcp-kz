import { AsyncLocalStorage } from "node:async_hooks";
import type { EntityMeta, ODataEntity } from "../types/odata.js";
import { EMPTY_GUID } from "./guid.js";
import { buildQuery, odataGuid, orTree } from "./query.js";
import { pointOf } from "./ref-reads.js";

/**
 * Карточки справочников, которые создаст ещё не подтверждённая операция. GUID им назначен в предпросмотре, поэтому
 * документ можно проверить целиком до записи контрагента и договора: проверки читают карточку по ссылке как обычно, а
 * ответ берётся из подготовленной операции. Действует только внутри предпросмотра зависимого документа. Перед записью
 * тот же документ проверяется уже по настоящим карточкам 1С.
 *
 * Подменяется только чтение по ссылке. Списки с другими условиями идут в 1С: у нового контрагента там и правда пусто.
 */
export interface PlannedCard {
  entitySet: string;
  row: ODataEntity;
}

const scope = new AsyncLocalStorage<ReadonlyMap<string, ODataEntity>>();
const keyOf = (set: string, ref: string) => `${set}|${ref.toLowerCase()}`;

export function withPlanned<T>(cards: readonly PlannedCard[], work: () => Promise<T>): Promise<T> {
  if (!cards.length) return work();
  const known = new Map(scope.getStore() ?? []);
  for (const card of cards) known.set(keyOf(card.entitySet, String(card.row.Ref_Key)), card.row);
  return scope.run(known, work);
}

/** Незаполненный реквизит 1С отдаёт пустым значением своего типа, а не пропускает. */
function emptyOf(type: string): unknown {
  if (/^Collection\(/.test(type)) return [];
  if (type === "Edm.Guid") return EMPTY_GUID;
  if (type === "Edm.Boolean") return false;
  if (type === "Edm.DateTime") return "0001-01-01T00:00:00";
  if (/^Edm\.(?:Double|Decimal|Int\d+|Single|Byte)$/.test(type)) return 0;
  return "";
}

/** Карточка в том виде, в каком её вернёт 1С сразу после записи команды. */
export function plannedCard(
  entitySet: string,
  ref: string,
  command: ODataEntity,
  meta: Pick<EntityMeta, "properties"> | undefined,
): PlannedCard {
  const blank = Object.fromEntries((meta?.properties ?? []).map((p) => [p.name, emptyOf(p.type ?? "")]));
  return {
    entitySet,
    row: {
      ...blank,
      DeletionMark: false,
      ...("IsFolder" in blank ? { IsFolder: false } : {}),
      ...command,
      Ref_Key: ref.toLowerCase(),
    } as ODataEntity,
  };
}

type Page = { value?: ODataEntity[] };

export async function plannedRead<T>(
  path: string,
  run: () => Promise<T>,
  list: (path: string) => Promise<Page>,
): Promise<T> {
  const cards = scope.getStore();
  const point = cards && pointOf(path);
  if (!point) return run();
  const own = point.refs
    .map((ref) => cards.get(keyOf(point.set, ref)))
    .filter((row): row is ODataEntity => row !== undefined);
  if (!own.length) return run();
  const { select, top } = point;
  const rows = own.map((row) =>
    select
      ? (Object.fromEntries(select.filter((f) => f in row).map((f) => [f, row[f]])) as ODataEntity)
      : structuredClone(row),
  );
  if (point.single) return rows[0] as T;
  const rest = point.refs.filter((ref) => !cards.has(keyOf(point.set, ref)));
  const written = rest.length
    ? ((
        await list(
          point.set +
            buildQuery({
              select,
              filter: orTree(rest.map((r) => `Ref_Key eq ${odataGuid(r)}`)),
              top: rest.length,
            }),
        )
      ).value ?? [])
    : [];
  const all = [...rows, ...written];
  return { value: top === undefined ? all : all.slice(0, top) } as T;
}
