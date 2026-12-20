import { expect, it } from "vitest";
import { readableResult } from "../src/tools/readable-result.js";
import { baseStore, fake1C, id } from "./support/fake-1c.js";

it("показывает подпись вида оборота в строках реализации без контекста набора", async () => {
  const store = baseStore();
  const ref = id(6789);
  const name = "Оказание услуг внутри страны";
  store["Catalog_ВидыРеализации"] = [{ Ref_Key: ref, Description: name, DeletionMark: false }];
  const f = fake1C({ store });
  const { view } = await readableResult(f.conn, "Реализация", {
    payload: { Услуги: [{ НДСВидОперацииРеализации_Key: ref }] },
  });
  expect(JSON.stringify(view)).toContain(name);
});
