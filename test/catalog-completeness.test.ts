import { describe, expect, it, vi } from "vitest";
import { fetchDuplicateCandidates, fetchMatches, IncompleteDuplicateCheck } from "../src/odata/pagination.js";
import { baseStore, BUYER, fake1C, id, ORG, type Row } from "./support/fake-1c.js";

const items = "Catalog_Номенклатура";
const party = "Catalog_Контрагенты";
const accounts = "Catalog_БанковскиеСчета";
const service = { name: "Тестовая услуга", isService: true };
const account = { ownerKind: "organization", ownerRef: ORG, accountNumber: " test a 01 ", bik: "TESTBANK" };
const setup = () => {
  const store = baseStore();
  Object.assign(store.Catalog_Банки![0]!, {
    БИК: account.bik,
    Code: account.bik,
    IsFolder: false,
    DeletionMark: false,
  });
  const f = fake1C({ store, honorSelect: true });
  f.conn.behavior.legacyEditConfirm = false;
  return f;
};

describe.each(["по имени", "по номеру"])("Постраничная сверка %s", (kind) => {
  const check = async (f: ReturnType<typeof setup>) => {
    const opts = { filter: "DeletionMark eq false" };
    const client = f.conn.client;
    return kind === "по имени"
      ? (await fetchDuplicateCandidates(client, items, opts, 4, 20)).rows
      : fetchMatches(client, items, opts, 4);
  };

  it.each([{ "odata.nextLink": items + "?$skip=1" }, { "@odata.count": 2 }])(
    "дочитывает короткую страницу с фактического смещения %j",
    async (hint) => {
      const f = setup();
      const request = vi.mocked(f.conn.client.request);
      request
        .mockResolvedValueOnce({ value: [{ Ref_Key: id(801) }], ...hint })
        .mockResolvedValueOnce({ value: [{ Ref_Key: id(802) }] });
      expect(await check(f)).toHaveLength(2);
      expect(request.mock.calls[1]![0]).toContain("$skip=1");
    },
  );
  it.each([
    {},
    { value: [], "odata.count": "1" },
    { value: [{ Ref_Key: id(801) }], "odata.count": "0" },
    { value: [{ Ref_Key: id(801) }], "@odata.nextLink": items + "?$skip=3" },
    { value: [{ Ref_Key: id(801) }], "odata.nextLink": items + "?$skiptoken=opaque" },
  ])("не признаёт неполное чтение отсутствием дубля %j", async (page) => {
    const f = setup();
    vi.mocked(f.conn.client.request).mockResolvedValueOnce(page);
    await expect(check(f)).rejects.toBeInstanceOf(IncompleteDuplicateCheck);
  });
  it("помнит счётчик первой страницы при обрыве следующей", async () => {
    const f = setup();
    vi.mocked(f.conn.client.request)
      .mockResolvedValueOnce({ value: [{ Ref_Key: id(801) }], "odata.count": "2" })
      .mockResolvedValueOnce({ value: [] });
    await expect(check(f)).rejects.toBeInstanceOf(IncompleteDuplicateCheck);
  });
});

it("восстанавливает страницу без value только полным ответом на тот же отбор", async () => {
  const f = setup();
  const request = vi.mocked(f.conn.client.request);
  const opts = { filter: "DeletionMark eq false", select: ["Ref_Key"] };
  request.mockResolvedValueOnce({}).mockResolvedValueOnce({ value: [{ Ref_Key: id(880), Code: "extra" }] });
  const page = await fetchDuplicateCandidates(f.conn.client, items, opts, 4, 20);
  expect(page.rows).toEqual([{ Ref_Key: id(880) }]);
  expect(request.mock.calls[1]![0]).toBe(request.mock.calls[0]![0].replace("&$select=Ref_Key", ""));
  request.mockResolvedValueOnce({}).mockResolvedValueOnce({});
  await expect(fetchDuplicateCandidates(f.conn.client, items, opts, 4, 20)).rejects.toBeInstanceOf(
    IncompleteDuplicateCheck,
  );
  expect(request).toHaveBeenCalledTimes(4);
});

it.each([
  ["write.catalog.create_nomenclature", items, service, "НаименованиеПолное"],
  ["write.catalog.create_nomenclature", items, service, "Услуга"],
  ["write.counterparty.create_counterparty", party, { name: service.name }, "Description"],
  ["write.counterparty.create_bank_account", accounts, account, "НомерСчета"],
] as const)("%s не создаёт при пропуске поля %s", async (tool, set, input, field) => {
  const f = setup();
  const pre = await f.call(tool, input);
  expect(pre.isError, JSON.stringify(pre.content)).toBeFalsy();
  f.store[set]!.push({
    ...(pre.structuredContent!.payload as Row),
    Ref_Key: id(804),
    DeletionMark: false,
    IsFolder: false,
  });
  const request = vi.mocked(f.conn.client.request);
  const send = request.getMockImplementation()!;
  request.mockImplementation(async (...args) => {
    const res = await send(...args);
    if (args[0].startsWith(set + "?") && (args[1] ?? "GET") === "GET") {
      const rows = (res as { value: Row[] }).value;
      for (const row of rows) if (row.Ref_Key === id(804)) delete row[field];
    }
    return res;
  });
  const result = await f.call(tool, {
    ...input,
    confirm: true,
    operationId: pre.structuredContent!.operationId,
  });
  expect(JSON.stringify(result.content)).toContain("Проверка дублей неполная");
  expect(f.posts).toHaveLength(0);
  expect(f.patches).toHaveLength(0);
});

it.each(["ЮридическоеЛицо", "ФизическоеЛицо"])("повтор БИН/ИИН при другом имени, %s", async (legalType) => {
  const f = setup();
  const tool = "write.counterparty.create_counterparty";
  const input = { name: "Тестовая карточка", inn: "1".padStart(12, "0"), legalType };
  const pre = await f.call(tool, input);
  expect(pre.isError).toBeFalsy();
  f.store[party]!.push({
    Ref_Key: id(805),
    Description: "Другое имя",
    ИдентификационныйКодЛичности: input.inn,
    DeletionMark: false,
  });
  const result = await f.call(tool, {
    ...input,
    confirm: true,
    operationId: pre.structuredContent!.operationId,
  });
  expect(JSON.stringify(result.content)).toContain("БИН/ИИН");
  expect(f.posts).toHaveLength(0);
});

it.each([BUYER, ORG])("пробелы и регистр счёта не позволяют создать дубль, владелец %s", async (owner) => {
  const f = setup();
  const tool = "write.counterparty.create_bank_account";
  const pre = await f.call(tool, account);
  expect(pre.structuredContent?.payload).toMatchObject({ НомерСчета: "TESTA01" });
  f.store[accounts]!.push({
    ...(pre.structuredContent!.payload as Row),
    Ref_Key: id(806),
    НомерСчета: "Te StA  01",
    Owner: owner,
    DeletionMark: false,
  });
  const result = await f.call(tool, {
    ...account,
    confirm: true,
    operationId: pre.structuredContent!.operationId,
  });
  expect(result.isError).toBe(true);
  expect(f.posts).toHaveLength(0);
});
