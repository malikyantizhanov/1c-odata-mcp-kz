import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { expect, it, vi } from "vitest";
import { ODataError } from "../src/odata/errors.js";
import { EDVS, ITEMS, SOURCES, VS, ZERO, rows, type Plan } from "../src/tools/edvs-plan.js";
import { args, fixture, READ, WRITE } from "./support/edvs.js";
import { fake1C, id, type Row } from "./support/fake-1c.js";

function data(result: CallToolResult): Row {
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  return result.structuredContent as Row;
}

async function withCatalogStep(twoItems = false, version = "AAAAAAAAAAA=") {
  const f = fixture();
  const [master, part] = f.store[ITEMS]!;
  const answers: Record<string, string> = { ["edvs_tn_" + master!.Ref_Key]: "1234567890" };
  Object.assign(master!, { КодТНВЭД: "", DataVersion: version });
  if (twoItems) {
    f.store[VS + "/Balance"]!.length = 0;
    Object.assign(part!, { ПризнакУчетаНаВиртуальномСкладе: null, DataVersion: "AAAAAAAAAAA=" });
    answers["edvs_tracking_" + part!.Ref_Key] = "без партии";
  }
  const request = { ...args, answers };
  const plan = data(await f.call(READ, request)).plan as Plan;
  expect(plan.catalogChanges).toHaveLength(twoItems ? 2 : 1);
  const input = { ...request, plan };
  const preview = data(await f.call(WRITE, input));
  expect([...f.patches, ...f.posts]).toEqual([]);
  return {
    f,
    master: master!,
    part: part!,
    request,
    plan,
    button: { ...input, operationId: preview.operationId, confirm: true },
  };
}

it.each(["opaque", "second"])(
  "ЭДВС останавливает запись и показывает подтверждённые изменения %s",
  async (mode) => {
    const { f, button, master, part } = await withCatalogStep(
      true,
      mode === "opaque" ? "opaque" : "AAAAAAAAAAA=",
    );
    const http = vi.mocked(f.conn.client.request);
    const perform = http.getMockImplementation()!;
    http.mockImplementation(async (...params) => {
      if (params[1] === "PATCH" && params[0].includes(String(part.Ref_Key)))
        part.DataVersion = "AAAAAAAAAAE=";
      return perform(...params);
    });
    const r = await f.call(WRITE, button);
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toMatchObject({ incomplete: true, savedRef: expect.any(String) });
    if (mode === "opaque") {
      expect(r.structuredContent?.versionCheck).toBe("unavailable");
      expect(f.patches.filter((x) => x.set === ITEMS)).toHaveLength(1);
    } else {
      expect(master.КодТНВЭД).toBe("1234567890");
      expect(r.structuredContent?.catalogUpdates).toEqual([expect.stringContaining("КодТНВЭД")]);
      expect(r.structuredContent?.outcome).toBe("applied_with_conflict");
      for (const replay of [
        await f.call(WRITE, button),
        await f.call("write.operation.status", { operationId: button.operationId }),
      ]) {
        expect(replay.isError).toBe(true);
        expect(replay.structuredContent?.catalogUpdates).toEqual(r.structuredContent?.catalogUpdates);
      }
    }
  },
);

it("повтор ЭДВС сохраняет конфликт версии в карточке номенклатуры", async () => {
  const { f, master, button } = await withCatalogStep(false, "AAAAAAAAAAA=");
  const http = vi.mocked(f.conn.client.request);
  const perform = http.getMockImplementation()!;
  http.mockImplementation(async (...params) => {
    if (params[1] === "PATCH" && params[0].startsWith(ITEMS + "(")) {
      master.DataVersion = "AAAAAAAAAAE=";
      master.Description += "!";
    }
    return perform(...params);
  });
  const result = await f.call(WRITE, button);
  const review = {
    incomplete: true,
    savedRef: f.posts.find((p) => p.set === EDVS)!.body.Ref_Key,
    outcome: "applied_with_conflict",
    differingFields: ["Description"],
  };
  for (const r of [
    result,
    await f.call(WRITE, button),
    await f.call("write.operation.status", { operationId: button.operationId }),
  ]) {
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toMatchObject(review);
  }
  expect(f.patches.filter((p) => p.set === ITEMS)).toHaveLength(1);
});

it("если справочник отклонил второй реквизит, новый запрос по основанию сообщает, что осталось заполнить", async () => {
  const { f, master, part, button } = await withCatalogStep(true);
  const http = vi.mocked(f.conn.client.request);
  const original = http.getMockImplementation()!;
  http.mockImplementation(async (...params) => {
    if (params[1] === "PATCH" && params[0].includes(ITEMS) && params[0].includes(String(part.Ref_Key))) {
      throw new ODataError({ kind: "bad_request", status: 400, message: "1С отклонила изменение признака." });
    }
    return original(...params);
  });
  const failed = await f.call(WRITE, button);
  expect(failed.isError).toBe(true);
  expect(JSON.stringify(failed.content)).toContain(part.Description);
  expect(master.КодТНВЭД).toBe("1234567890");
  expect(part.ПризнакУчетаНаВиртуальномСкладе).toBeNull();
  expect(
    (await f.call("write.operation.status", { operationId: button.operationId })).structuredContent,
  ).toMatchObject({ status: "unverifiable", incomplete: true, savedRef: expect.any(String) });
  const restart = fake1C({ store: f.store, honorSelect: true });
  restart.conn.behavior.writeJournalDir = f.conn.behavior.writeJournalDir;
  const fresh = data(await restart.call(READ, args));
  expect(fresh.status).toBe("existing");
  const doc = rows(fresh.documents)[0]!;
  expect(doc.productSourceRef).toBeTruthy();
  http.mockImplementation(original);
  expect(data(await f.call(WRITE, button)).ref).toBe(doc.Ref_Key);
  expect(f.posts.filter((p) => p.set === EDVS)).toHaveLength(1);
  expect(part.ПризнакУчетаНаВиртуальномСкладе).toBe(false);
  expect(String(doc.warning || fresh.message || "")).toMatch(/номенклатур|справочник/i);
  expect(doc.warning).toContain(part.Description);
  expect(doc.warning).toContain(button.operationId);
  expect(doc.warning).not.toContain(master.Description);
  expect(rows(data(await restart.call(READ, args)).documents)[0]!.warning).toBeUndefined();
});

it("после изменения поля в другом сеансе берёт фактический статус ЭДВС из последнего чтения", async () => {
  const { f, master, button } = await withCatalogStep();
  const http = vi.mocked(f.conn.client.request);
  const original = http.getMockImplementation()!;
  let manualPost = false;
  http.mockImplementation(async (...params) => {
    const result = await original(...params);
    if (params[1] === "PATCH" && params[0].includes(ITEMS)) {
      const draft = f.store[EDVS]!.find((row) => row.ДокументОснование === args.basisRef)!;
      expect(rows(draft.Товары)[0]?.ИсточникПроисхождения_Key).toBe(f.store[SOURCES]!.at(-1)!.Ref_Key);
      draft.Posted = true; // The second session conducts the completed draft while the item PATCH is in flight.
      manualPost = true;
    }
    return result;
  });
  const result = await f.call(WRITE, button);
  expect(manualPost).toBe(true);
  expect(master.КодТНВЭД).toBe("1234567890");
  expect(f.actions).toEqual([]);
  const doc = f.store[EDVS]!.find((row) => row.ДокументОснование === args.basisRef)!;
  expect(doc.Posted).toBe(true);
  expect(data(result).posted).toBe(true);
  expect(data(result).note).toMatch(/проведен|проведён|проведения/i);
  expect(data(result).note).not.toMatch(/проведите/i);
  expect(data(await f.call(WRITE, button)).posted).toBe(true);
});

it("после отказа первого элемента справочника сообщает также о согласованном поле следующего", async () => {
  const { f, master, part, button } = await withCatalogStep(true);
  const http = vi.mocked(f.conn.client.request);
  const original = http.getMockImplementation()!;
  http.mockImplementation(async (...params) => {
    if (params[1] === "PATCH" && params[0].includes(ITEMS) && params[0].includes(String(master.Ref_Key)))
      throw new ODataError({
        kind: "bad_request",
        status: 400,
        message: "Поле изделия недоступно для записи.",
      });
    return original(...params);
  });
  const rejected = await f.call(WRITE, button);
  expect(rejected.isError).toBe(true);
  expect(f.posts.filter((p) => p.set === EDVS)).toHaveLength(1);
  expect(master.КодТНВЭД).toBe("");
  expect(part.ПризнакУчетаНаВиртуальномСкладе).toBeNull();
  const message = rejected.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
  expect(message).toContain(master.Description);
  expect(message).toContain(part.Description);
  expect(message).toContain("ПризнакУчетаНаВиртуальномСкладе");
  expect(message).toMatch(/^Не записаны/);
  expect(message.indexOf(String(part.Description))).toBeLessThan(
    message.indexOf("Продолжите исходную операцию"),
  );
});

it("просьба заполнить код только в ЭДВС сохраняет документ без записи в номенклатуру", async () => {
  const { f, master, request, plan } = await withCatalogStep();
  // This 1C accepts the same document without updating the master when the directory does not supply an ETag.
  const other = fixture(),
    otherMaster = other.store[ITEMS]![0]!;
  otherMaster.КодТНВЭД = "";
  const control = data(await other.call(READ, request)).plan as Plan;
  expect(control.document).toEqual(plan.document);
  expect(control.catalogChanges).toBeUndefined();
  const dry = data(await other.call(WRITE, { ...request, plan: control }));
  expect(
    data(await other.call(WRITE, { ...request, plan: control, operationId: dry.operationId, confirm: true }))
      .created,
  ).toBe(true);
  expect(otherMaster.КодТНВЭД).toBe("");
  const proposed = structuredClone(plan);
  delete proposed.catalogChanges;
  const result = data(await f.call(READ, { ...request, proposedPlan: proposed }));
  expect(result.status, String(result.message)).toBe("ready");
  expect((result.plan as Plan).catalogChanges ?? []).toHaveLength(0);
  const input = { ...request, plan: result.plan };
  const pre = data(await f.call(WRITE, input));
  const done = data(await f.call(WRITE, { ...input, operationId: pre.operationId, confirm: true }));
  expect(rows(f.store[EDVS]!.find((r) => r.Ref_Key === done.ref)!.Товары)[0]?.КодТНВЭД).toBe("1234567890");
  expect(master.КодТНВЭД).toBe("");
});

it("заданный вопрос о GTIN нового изделия остаётся до ответа при поочерёдном вводе реквизитов", async () => {
  const f = fixture();
  const master = f.store[ITEMS]![0]!;
  f.history.Товары = [{ ...rows(f.history.Товары)[0], Товар: id(96001) }];
  Object.assign(master, { КодТНВЭД: "", DataVersion: "AAAAAAAAAAA=" });
  const tn = "edvs_tn_" + master.Ref_Key,
    gtin = "edvs_gtin_" + master.Ref_Key;
  const initial = data(await f.call(READ, args));
  expect(rows(initial.choices).map((q) => q.field)).toEqual(expect.arrayContaining([tn, gtin]));
  const answers = { [tn]: "1234567890" };
  const partial = data(await f.call(READ, { ...args, answers }));
  const explicit = data(await f.call(READ, { ...args, answers: { ...answers, [gtin]: "0000000000017" } }));
  expect(explicit.status).toBe("ready");
  expect(rows((explicit.plan as Plan).document.Товары)[0]?.GTIN).toBe("0000000000017");
  expect(rows(partial.choices).map((q) => q.field)).toContain(gtin);
});

it.each(["Деталь", "Опора"])(
  "предлагает код похожего изделия после первых сорока элементов группы: %s",
  async (prefix) => {
    const f = fixture();
    const master = f.store[ITEMS]![0]!;
    const gs = f.store.Catalog_ГСВС![0]!.Ref_Key;
    const group = id(96201);
    f.history.Товары = [];
    Object.assign(master, {
      Parent_Key: group,
      КодТНВЭД: "",
      ГСВС_Key: ZERO,
      Description: "Опора учебная новая",
    });
    for (let i = 0; i < 42; i++) {
      f.store[ITEMS]!.push({
        Ref_Key: id(96300 + i),
        Parent_Key: group,
        Description: prefix + " " + i,
        КодТНВЭД: "",
        DeletionMark: false,
        IsFolder: false,
      });
    }
    const sibling = {
      Ref_Key: id(96401),
      Parent_Key: group,
      Description: "Опора учебная стандартная",
      КодТНВЭД: "1234567890",
      ГСВС_Key: gs,
      DeletionMark: false,
      IsFolder: false,
    };
    f.store[ITEMS]!.push(sibling);
    const options = async () => {
      const response = data(await f.call(READ, args));
      const choice = rows(response.choices).find((q) => q.field === "edvs_tn_" + master.Ref_Key)!;
      return rows(choice.options).map((o) => o.value);
    };
    const first = await options();
    f.store[ITEMS]!.pop();
    f.store[ITEMS]!.unshift(sibling);
    expect(await options()).toContain(sibling.КодТНВЭД);
    expect(first).toContain(sibling.КодТНВЭД);
  },
);

it("квитанция нескольких реквизитов перечисляет успешно сохранённые позиции и последнюю отклонённую", async () => {
  const f = fixture();
  const [product, firstComponent] = f.store[ITEMS]!;
  Object.assign(product!, { КодТНВЭД: "", DataVersion: "AAAAAAAAAAA=" });
  const answers: Record<string, string> = { ["edvs_tn_" + product!.Ref_Key]: "1234567890" };
  const part = rows(f.kit.Комплектующие)[0]!;
  const postings = f.store["AccountingRegister_Типовой/RecordsWithExtDimensions"]!;
  f.store[VS + "/Balance"]!.length = 0;
  const names = [
    "Верхняя опора",
    "Промежуточная опора",
    "Нижняя опора",
    "Левая направляющая",
    "Правая направляющая",
    "Замыкающая вставка",
  ];
  let refused: Row = firstComponent!;
  for (const [index, name] of names.entries()) {
    const item = index === 0 ? firstComponent! : { ...firstComponent, Ref_Key: id(96411 + index) };
    Object.assign(item, {
      Description: name,
      ПризнакУчетаНаВиртуальномСкладе: null,
      DataVersion: "AAAAAAAAAAA=",
    });
    answers["edvs_tracking_" + item.Ref_Key] = "без партии";
    if (index > 0) {
      f.store[ITEMS]!.push(item);
      rows(f.kit.Комплектующие).push({ ...part, Номенклатура_Key: item.Ref_Key });
      postings.push({ ...postings[0], ExtDimensionCr1: item.Ref_Key });
    }
    refused = item;
  }
  const request = { ...args, answers };
  const draft = data(await f.call(READ, request));
  expect(draft.status).toBe("ready");
  const input = { ...request, plan: draft.plan };
  const pre = data(await f.call(WRITE, input));
  const http = vi.mocked(f.conn.client.request);
  const send = http.getMockImplementation()!;
  http.mockImplementation(async (...params) => {
    if (params[1] === "PATCH" && params[0].includes(ITEMS) && params[0].includes(String(refused.Ref_Key)))
      throw new ODataError({ kind: "bad_request", status: 400, message: "Реквизит недоступен для записи." });
    return send(...params);
  });
  const failed = await f.call(WRITE, { ...input, operationId: pre.operationId, confirm: true });
  expect(failed.isError).toBe(true);
  const message = failed.content
    .filter((r) => r.type === "text")
    .map((r) => r.text)
    .join("\n");
  for (const name of names) expect(message).toContain(name);
  expect(message).toContain("Не записаны");
  expect(refused.ПризнакУчетаНаВиртуальномСкладе).toBeNull();
  expect(f.patches.filter((p) => p.set === ITEMS)).toHaveLength(names.length);
  if (process.env.EDVS_REVIEW_RECEIPT === "1")
    process.stdout.write(
      "EDVS_REVIEW_RECEIPT " + JSON.stringify({ message, refused: refused.Description }) + "\n",
    );
});

it("при выборочном отказе от справочника сохраняет только оставленный шаг, включая повтор кнопки", async () => {
  const { f, master, part, request, plan } = await withCatalogStep(true);
  const proposed = { ...plan, catalogChanges: plan.catalogChanges!.filter((c) => c.item === part.Ref_Key) };
  const edited = data(await f.call(READ, { ...request, proposedPlan: proposed }));
  expect(edited.status).toBe("ready");
  expect((edited.plan as Plan).catalogChanges).toEqual(proposed.catalogChanges);
  const input = { ...request, plan: edited.plan };
  const preview = data(await f.call(WRITE, input));
  const button = { ...input, operationId: preview.operationId, confirm: true };
  const saved = data(await f.call(WRITE, button));
  expect(data(await f.call(WRITE, button)).ref).toBe(saved.ref);
  expect(master.КодТНВЭД).toBe("");
  expect(part.ПризнакУчетаНаВиртуальномСкладе).toBe(false);
  expect(f.patches.filter((p) => p.set === ITEMS)).toHaveLength(1);
  const doc = f.store[EDVS]!.find((r) => r.Ref_Key === saved.ref)!;
  expect(rows(doc.Товары)[0]?.КодТНВЭД).toBe("1234567890");
  expect(f.store[SOURCES]!.find((r) => r.Ref_Key === saved.productSourceRef)?.КодТНВЭД).toBe("1234567890");
});

it("не позволяет добавить постороннее поле в согласованный шаг номенклатуры", async () => {
  const { f, request, plan } = await withCatalogStep();
  const proposed = { ...plan, catalogChanges: [{ ...plan.catalogChanges![0]!, field: "Description" }] };
  expect(data(await f.call(READ, { ...request, proposedPlan: proposed })).status).toBe("review");
  expect((await f.call(WRITE, { ...request, plan: proposed })).isError).toBe(true);
  expect([...f.posts, ...f.patches]).toEqual([]);
});

it("после ручного проведения проверяет результат действий бухгалтера перед повтором", async () => {
  const { f, master, request, button } = await withCatalogStep();
  const http = vi.mocked(f.conn.client.request);
  const original = http.getMockImplementation()!;
  http.mockImplementation(async (...params) => {
    if (params[1] === "PATCH" && params[0].includes(ITEMS))
      throw new ODataError({ kind: "bad_request", status: 400, message: "Учебный отказ" });
    return original(...params);
  });
  expect((await f.call(WRITE, button)).isError).toBe(true);
  const doc = f.store[EDVS]!.find((r) => r.ДокументОснование === args.basisRef)!;
  doc.Posted = true;
  const readsBefore = f.patches.length;
  const unfinished = await f.call(WRITE, button);
  expect(unfinished.isError).toBe(true);
  expect(JSON.stringify(unfinished.content)).toMatch(/проведения/);
  expect(rows(data(await f.call(READ, request)).documents)[0]!.warning).toContain("КодТНВЭД");
  master.КодТНВЭД = "1234567890";
  const existing = data(await f.call(WRITE, button));
  expect(existing).toMatchObject({ posted: true, ref: doc.Ref_Key });
  expect(existing.note).not.toMatch(/проведите/i);
  expect(data(await f.call("write.operation.status", { operationId: button.operationId })).status).toBe(
    "succeeded",
  );
  expect(f.posts.filter((r) => r.set === EDVS)).toHaveLength(1);
  expect(f.patches).toHaveLength(readsBefore);
  expect(f.actions).toEqual([]);
});

it("останавливает второй PATCH при изменении реквизитов первой позиции в 1С", async () => {
  const { f, button, master, part } = await withCatalogStep(true);
  const http = vi.mocked(f.conn.client.request);
  const original = http.getMockImplementation()!;
  http.mockImplementation(async (...params) => {
    const result = await original(...params);
    if (params[1] === "PATCH" && params[0].includes(String(master.Ref_Key))) {
      master.Description = "Changed item";
      return { ...master };
    }
    return result;
  });
  const first = await f.call(WRITE, button);
  const status = await f.call("write.operation.status", { operationId: button.operationId });
  const replay = await f.call(WRITE, button);
  for (const answer of [first, status, replay]) {
    expect(answer.isError, JSON.stringify(answer.content)).toBe(true);
    expect(answer.structuredContent).toMatchObject({
      incomplete: true,
      differingFields: ["Description"],
      catalogUpdates: [expect.stringContaining("КодТНВЭД")],
    });
  }
  expect(f.patches.filter((p) => p.set === ITEMS)).toHaveLength(1);
  expect(part.ПризнакУчетаНаВиртуальномСкладе).toBeNull();
});

it.each(["conflict", "success", "reject"])(
  "EDVS catalog detail on cold status and replay %s",
  async (mode) => {
    const { f, button, master, part } = await withCatalogStep(true);
    const operationId = button.operationId;
    const root = f.conn.behavior.writeJournalDir;
    const dir = join(root, (await readdir(root))[0]!);
    const http = vi.mocked(f.conn.client.request);
    const original = http.getMockImplementation()!;
    http.mockImplementation(async (...params) => {
      if (params[1] === "PATCH" && params[0].includes(String(part.Ref_Key))) {
        if (mode === "conflict") part.DataVersion = "AAAAAAAAAAE=";
        if (mode === "reject")
          throw new ODataError({ kind: "bad_request", status: 400, message: "rejected by 1C" });
      }
      return original(...params);
    });
    const initial = await f.call(WRITE, button);
    expect(master.КодТНВЭД).toBe("1234567890");
    const written = initial.structuredContent?.catalogUpdates;
    expect(written, JSON.stringify(initial.content)).toHaveLength(mode === "success" ? 2 : 1);
    const raw = await readFile(join(dir, operationId + ".json"), "utf8");
    expect(raw).not.toContain("1234567890");
    const other = fake1C({ store: f.store, honorSelect: true });
    other.conn.behavior.writeJournalDir = f.conn.behavior.writeJournalDir;
    const status = await other.call("write.operation.status", { operationId });
    const replay = await other.call(WRITE, button);
    expect(other.posts).toHaveLength(0);
    expect
      .soft(status.structuredContent?.catalogUpdates, JSON.stringify(status.structuredContent))
      .toEqual(written);
    if (mode !== "reject") {
      expect(other.patches).toHaveLength(0);
      expect(replay.structuredContent?.catalogUpdates, JSON.stringify(replay.structuredContent)).toEqual(
        written,
      );
    }
  },
);

it.each(["missing-key", "missing-command", "refKey"])(
  "повтор ЭДВС после таймаута проверяет исходный снимок %s",
  async (mode) => {
    const { f, button } = await withCatalogStep(true);
    const root = f.conn.behavior.writeJournalDir;
    const dir = join(root, (await readdir(root))[0]!);
    f.failOn((set) => (set === EDVS ? new ODataError({ kind: "timeout", message: "lost" }) : undefined));
    const failed = await f.call(WRITE, button);
    expect(failed.isError).toBe(true);
    expect(f.posts).toHaveLength(0);
    if (mode === "missing-key") await rm(join(dir, ".snapshot-key"));
    else {
      const file = join(dir, button.operationId + ".json");
      const entry = JSON.parse(await readFile(file, "utf8"));
      if (mode === "refKey") entry.refKey = id(811);
      else delete entry.command;
      await writeFile(file, JSON.stringify(entry));
    }
    const other = fake1C({ store: f.store, honorSelect: true });
    other.conn.behavior.writeJournalDir = f.conn.behavior.writeJournalDir;
    const replay = await other.call(WRITE, button);
    expect(
      other.posts.map((p) => p.set),
      JSON.stringify(replay.structuredContent),
    ).toEqual([]);
    expect(other.patches).toHaveLength(0);
    expect(replay.isError).toBe(true);
  },
);
