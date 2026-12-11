import { expect, it } from "vitest";
import { baseStore, fake1C, id, KZT, ORG } from "./support/fake-1c.js";

const tool = "write.counterparty.create_bank_account";
const entity = "Catalog_БанковскиеСчета";
// Аргументы own_account из statement_pipeline.build_plan.
const args = {
  ownerKind: "organization",
  ownerRef: ORG,
  accountNumber: "KZ758560000000000001",
  bik: "TESTKZKA",
  currency: "KZT",
};

function bankStore() {
  const store = baseStore();
  Object.assign(store.Catalog_Банки![0]!, {
    Code: "000001",
    БИК: "TESTKZKA",
    Description: "Банк для теста",
    DeletionMark: false,
    IsFolder: false,
  });
  return store;
}

it.each([
  ["398", "Тенге", "KZT"],
  ["840", "Доллар США", "USD"],
])("счёт организации в валюте %s из справочника с русским наименованием", async (code, name, iso) => {
  const store = bankStore();
  const currencyRef = iso === "KZT" ? KZT : id(840);
  store.Catalog_Валюты = [{ Ref_Key: currencyRef, Code: code, Description: name, DeletionMark: false }];
  const db = fake1C({ store });
  const values = { ...args, currency: iso };
  const preview = await db.call(tool, values);
  expect(db.posts).toHaveLength(0);
  expect(preview.isError, JSON.stringify(preview.content)).toBeFalsy();
  const done = await db.call(tool, {
    ...values,
    operationId: preview.structuredContent!.operationId,
    confirm: true,
  });
  expect(done.isError).toBeFalsy();
  expect(db.posts[0]!.body.ВалютаДенежныхСредств_Key).toBe(currencyRef);
});

it.each(["unchanged", "already-created"])("подтверждение нового ИИК — %s", async (state) => {
  const db = fake1C({ store: bankStore() });
  const preview = await db.call(tool, args);
  expect(preview.isError, JSON.stringify(preview.content)).toBeFalsy();
  expect(db.posts).toHaveLength(0);
  if (state === "already-created") {
    db.store[entity]!.push({
      ...db.store[entity]![0]!,
      Ref_Key: id(918),
      Description: args.accountNumber,
      НомерСчета: args.accountNumber,
      DeletionMark: false,
      ВалютаДенежныхСредств_Key: KZT,
    });
  }
  const confirm = { ...args, operationId: preview.structuredContent!.operationId, confirm: true };
  const done = await db.call(tool, confirm);
  if (state === "unchanged") {
    expect(done.isError).toBeFalsy();
    expect((await db.call(tool, confirm)).isError).toBeFalsy();
  }
  const matches = db.store[entity]!.filter(
    (row) => row.НомерСчета === args.accountNumber && row.Owner === ORG,
  );
  expect(matches.map((row) => row.Ref_Key)).toHaveLength(1);
});
