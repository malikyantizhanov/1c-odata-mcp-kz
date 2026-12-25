import { describe, expect, it, vi } from "vitest";
import { ODataClient } from "../src/odata/client.js";
import { ODataError } from "../src/odata/errors.js";
import { buildQuery, odataGuid } from "../src/odata/query.js";
import { withReadScope } from "../src/odata/read-scope.js";
import { pointOf } from "../src/odata/ref-reads.js";
import type { ODataEntity } from "../src/types/odata.js";
import { fake1C } from "./support/fake-1c.js";

/** Карточки по ссылке внутри одного вызова: чтения, пришедшие вместе, — один запрос к 1С; ответ тот же. */

const SET = "Catalog_Контрагенты";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const card = (n: number) => ({ Ref_Key: id(n), Description: `К${n}`, Code: String(n), DeletionMark: false });
const list = (refs: number[], select?: string[], top = refs.length + 1) =>
  SET +
  buildQuery({
    select,
    filter:
      refs.length === 1
        ? `Ref_Key eq ${odataGuid(id(refs[0]!))}`
        : `(${refs.map((n) => `Ref_Key eq ${odataGuid(id(n))}`).join(" or ")})`,
    top,
    skip: 0,
  });
const one = (n: number, select?: string[]) => `${SET}(${odataGuid(id(n))})${buildQuery({ select })}`;

function base(known: number[], refuse?: (select: string[] | undefined) => boolean) {
  const { client } = fake1C({ store: {} }).conn;
  const paths: string[] = [];
  vi.spyOn(client, "request").mockImplementation((async (path: string) => {
    paths.push(path);
    const point = pointOf(path)!;
    if (refuse?.(point.select))
      throw new ODataError({ kind: "bad_request", message: "Нет реквизита", url: path });
    const rows = point.refs
      .filter((ref) => known.some((n) => id(n) === ref))
      .map((ref) => {
        const row: ODataEntity = card(known.find((n) => id(n) === ref)!);
        return point.select ? Object.fromEntries(point.select.map((f) => [f, row[f]])) : row;
      });
    if (!point.single) return { value: rows };
    if (!rows[0]) throw new ODataError({ kind: "not_found", message: "Не найден", url: path });
    return rows[0];
  }) as ODataClient["request"]);
  return { client, paths };
}

describe("карточки справочников по ссылке", () => {
  it("чтения разных карточек и реквизитов, пришедшие вместе, уходят одним запросом", async () => {
    const { client, paths } = base([1, 2, 3]);
    const { value } = await withReadScope(client, () =>
      Promise.all([
        client.getCollection(list([1], ["Ref_Key", "Description"])),
        client.getCollection(list([1], ["Ref_Key", "DeletionMark"])),
        client.getCollection(list([2, 3], ["Ref_Key", "Code"])),
        client.getEntity(one(3, ["Description"])),
        client.getCollection(list([9], ["Ref_Key"])),
      ]),
    );
    expect(paths).toHaveLength(1);
    expect(value.map((v) => ("value" in v ? v.value : v))).toEqual([
      [{ Ref_Key: id(1), Description: "К1" }],
      [{ Ref_Key: id(1), DeletionMark: false }],
      [
        { Ref_Key: id(2), Code: "2" },
        { Ref_Key: id(3), Code: "3" },
      ],
      { Description: "К3" },
      [],
    ]);
  });

  it("прочитанная карточка повторно не запрашивается; недостающий реквизит дочитывается", async () => {
    const { client, paths } = base([1]);
    await withReadScope(client, async () => {
      await client.getEntity(one(1));
      expect(await client.getCollection(list([1], ["Ref_Key", "Code"]))).toEqual({
        value: [{ Ref_Key: id(1), Code: "1" }],
      });
    });
    expect(paths).toHaveLength(1);
    await withReadScope(client, async () => {
      await client.getCollection(list([1], ["Ref_Key", "Code"]));
      await client.getCollection(list([1], ["Ref_Key", "Description"]));
    });
    expect(paths).toHaveLength(3);
  });

  it("карточки целиком, в том числе без параметров адреса, — тоже одним запросом и в виде карточки", async () => {
    const { client, paths } = base([1, 2, 3]);
    const { value } = await withReadScope(client, () =>
      Promise.all([
        client.getEntity(`${SET}(${odataGuid(id(1))})`),
        client.getEntity(`${SET}(${odataGuid(id(2))})`),
        client.getEntity(one(3)),
      ]),
    );
    expect(paths).toHaveLength(1);
    expect(value).toEqual([card(1), card(2), card(3)]);

    // В списке 1С повторяет в каждой строке ссылку на карточку и адреса навигации — в карточке их нет.
    const lines = (n: number, extra: object) => [{ LineNumber: "1", Состав: `С${n}`, ...extra }];
    vi.spyOn(client, "request").mockImplementation((async (path: string) => ({
      value: pointOf(path)!.refs.map((ref, i) => ({
        ...card(i + 1),
        Состав: lines(i + 1, { Ref_Key: ref, "Состав@navigationLinkUrl": "x" }),
      })),
    })) as ODataClient["request"]);
    const read = await withReadScope(client, () =>
      Promise.all([1, 2].map((n) => client.getEntity(`${SET}(${odataGuid(id(n))})`))),
    );
    expect(read.value).toEqual([1, 2].map((n) => ({ ...card(n), Состав: lines(n, {}) })));
  });

  it("неизвестный реквизит в пачке — отказ только тому, кто его просил", async () => {
    const { client } = base([1, 2], (select) => Boolean(select?.includes("Нет")));
    const { value } = await withReadScope(client, () =>
      Promise.allSettled([
        client.getCollection(list([1], ["Ref_Key", "Code"])),
        client.getCollection(list([2], ["Ref_Key", "Нет"])),
      ]),
    );
    expect(value[0]).toMatchObject({ status: "fulfilled", value: { value: [{ Code: "1" }] } });
    expect(value[1]).toMatchObject({ status: "rejected", reason: { kind: "bad_request" } });
  });

  it("карточки по ключу нет — ошибка самой 1С, как у отдельного чтения", async () => {
    const { client } = base([1]);
    const { value } = await withReadScope(client, () =>
      Promise.allSettled([client.getEntity(one(1)), client.getEntity(one(7)), client.findEntity(one(8))]),
    );
    expect(value.map((v) => v.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
    expect(value[1]).toMatchObject({ reason: { kind: "not_found" } });
    expect(value[2]).toMatchObject({ value: undefined });
  });

  it("300 карточек — несколько адресов, каждый в пределах длины", async () => {
    const all = Array.from({ length: 300 }, (_, i) => i + 1);
    const { client, paths } = base(all);
    const { value } = await withReadScope(client, () =>
      Promise.all(all.map((n) => client.getCollection(list([n], ["Ref_Key", "Code"])))),
    );
    expect(value.map((v) => v.value[0]!.Code)).toEqual(all.map(String));
    expect(paths.length).toBeLessThanOrEqual(4);
    expect(Math.max(...paths.map((p) => new URL(p, "https://1c.test/odata/").href.length))).toBeLessThan(
      8000,
    );
  });

  it("отборы с другими условиями, документы и страницы не объединяются", () => {
    const filter = (f: string, extra = {}) => pointOf(SET + buildQuery({ filter: f, top: 2, ...extra }));
    expect(filter(`Ref_Key eq ${odataGuid(id(1))} and DeletionMark eq false`)).toBeUndefined();
    expect(filter(`Owner_Key eq ${odataGuid(id(1))}`)).toBeUndefined();
    expect(filter(`Ref_Key eq ${odataGuid(id(1))}`, { skip: 5 })).toBeUndefined();
    expect(filter(`Ref_Key eq ${odataGuid(id(1))}`, { orderby: "Code" })).toBeUndefined();
    expect(pointOf(`Document_СчетФактура(${odataGuid(id(1))})?$format=json`)).toBeUndefined();
    expect(pointOf(`${SET}?$format=json`)).toBeUndefined();
    expect(pointOf(SET)).toBeUndefined();
  });

  it("вне общей области чтения запросы уходят по одному, как раньше", async () => {
    const { client, paths } = base([1, 2]);
    await Promise.all([client.getEntity(one(1)), client.getEntity(one(2))]);
    expect(paths).toHaveLength(2);
  });
});
