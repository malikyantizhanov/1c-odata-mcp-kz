import { expect, it, vi } from "vitest";
import { baseStore, BUYER, ORG, SERVICE_NAME, fake1C, id, type Row } from "./support/fake-1c.js";
const set = "Document_СчетНаОплатуПокупателю";
const status = "write.operation.status";
const target = id(787);
function setup() {
  const store = baseStore();
  store[set] = [
    {
      Ref_Key: target,
      Контрагент_Key: BUYER,
      Организация_Key: ORG,
      Date: "2026-11-03T01:00:00",
      Posted: false,
      DeletionMark: false,
      DataVersion: "AAAAAAAAAAA=",
      СуммаДокумента: 100,
      Комментарий: "before",
      Number: "123",
    },
  ];
  const f = fake1C({ store, printOnCreate: false });
  f.conn.behavior.legacyEditConfirm = false;
  const another = () => {
    const g = fake1C({ store, printOnCreate: false });
    g.conn.behavior.writeJournalDir = f.conn.behavior.writeJournalDir;
    g.conn.behavior.legacyEditConfirm = false;
    expect(g.conn.cfg.baseUrl).toBe(f.conn.cfg.baseUrl);
    return g;
  };
  return { store, f, another };
}
it.each(
  ["POST", "PATCH", "mismatch"].flatMap((method) =>
    ["same connection", "same volume"].flatMap((scope) =>
      [false, true].map((lateStatus) => ({ method, scope, lateStatus })),
    ),
  ),
)(
  "preserves the observed $method conflict ($scope, late status $lateStatus)",
  async ({ method, scope, lateStatus }) => {
    const { store, f, another } = setup();
    const tool = method === "POST" ? "write.document.create_document" : "write.document.update_document";
    const args: Row =
      method === "POST"
        ? { entitySet: set, date: "2026-11-03", fields: { СуммаДокумента: 200, Контрагент_Key: BUYER } }
        : { entitySet: set, ref: target, fields: { Комментарий: "approved" } };
    const pre = await f.call(tool, args);
    expect(pre.isError, JSON.stringify(pre.content)).toBeFalsy();
    const operationId = pre.structuredContent!.operationId;
    const button = { ...args, operationId, confirm: true };
    const request = vi.mocked(f.conn.client.request),
      send = request.getMockImplementation()!;
    let arrive!: () => void, resume!: () => void;
    const arrived = new Promise<void>((resolve) => {
      arrive = resolve;
    });
    const paused = new Promise<void>((resolve) => {
      resume = resolve;
    });
    request.mockImplementation(async (...params) => {
      const out = await send(...params);
      if (params[1] === (method === "mismatch" ? "PATCH" : method)) {
        // The reply is in transit, the server-side write has completed.
        const original = structuredClone(out);
        arrive();
        await paused;
        return original;
      }
      return out;
    });
    const g = scope === "same connection" ? f : another();
    const pending = f.call(tool, button);
    await Promise.race([
      arrived,
      pending.then((out) => {
        throw new Error(JSON.stringify(out.content));
      }),
    ]);
    const saved = store[set]!.at(-1)!;
    if (method === "mismatch") saved.Комментарий = "different";
    else {
      saved.СуммаДокумента = 250;
      saved.DataVersion = "AAAAAAAAAAI=";
    }
    if (lateStatus) {
      // Статус уже читает чужую правку. Ответ исполнителю приходит раньше окончания GET.
      const get = g.conn.client.getEntity.bind(g.conn.client);
      vi.spyOn(g.conn.client, "getEntity").mockImplementationOnce(async (path) => {
        const row = await get(path);
        resume();
        await new Promise((resolve) => setTimeout(resolve, 25));
        return row;
      });
    }
    const earlier = await g.call(status, { operationId }).finally(resume);
    const immediate = await pending;
    const stored = await g.conn.client.operationEntry(String(operationId));
    const h = another();
    const final = await h.call(status, { operationId });
    const replay = await h.call(tool, button);
    expect(f.posts.length + f.patches.length + h.posts.length + h.patches.length).toBe(1);
    const conflict =
      method === "POST"
        ? "creation_conflict"
        : method === "mismatch"
          ? "outcome_unknown"
          : "applied_with_conflict";
    expect(earlier.structuredContent?.outcome, JSON.stringify(earlier.content)).toBe(conflict);
    expect(stored?.state).toBe(conflict);
    for (const r of [immediate, final, replay]) {
      expect.soft(r.structuredContent?.outcome).toBe(conflict);
      expect.soft(r.isError).toBe(true);
      expect(r.structuredContent?.differingFields).toContain(
        method === "mismatch" ? "Комментарий" : "СуммаДокумента",
      );
      expect(r.structuredContent?.unknown).toBe(true);
    }
  },
);

function pause() {
  let resume!: () => void;
  const waiting = new Promise<void>((resolve) => {
    resume = resolve;
  });
  return { waiting, resume };
}

it.each(["contract", "invoice"].flatMap((step) => [true, false].map((shared) => ({ step, shared }))))(
  "parent status holds the $step confirmation until its conflict is recorded, shared client $shared",
  async ({ step, shared }) => {
    const contracts = "Catalog_ДоговорыКонтрагентов";
    const store = baseStore();
    if (step === "contract") store[contracts] = [];
    const f = fake1C({ store, printOnCreate: false });
    const reader = shared ? f : fake1C({ store, printOnCreate: false });
    reader.conn.behavior.writeJournalDir = f.conn.behavior.writeJournalDir;
    f.conn.behavior.legacyEditConfirm = reader.conn.behavior.legacyEditConfirm = false;
    const args = {
      buyer: BUYER,
      date: "2026-10-08",
      lines: [{ kind: "service", name: SERVICE_NAME, quantity: 1, price: 100 }],
    };
    const operationId = (await f.quick(args)).structuredContent!.operationId;
    const submit = () => f.quick({ ...args, confirm: true, operationId });
    const posted = pause(),
      reply = pause(),
      detected = pause(),
      persist = pause();
    const entity = step === "contract" ? contracts : set;
    const request = vi.mocked(f.conn.client.request);
    const send = request.getMockImplementation()!;
    request.mockImplementation(async (...params) => {
      const result = await send(...params);
      if (params[1] !== "POST" || !params[0].startsWith(entity + "?")) return result;
      const snapshot = structuredClone(result);
      posted.resume();
      await reply.waiting;
      return snapshot;
    });
    const record = reader.conn.client.recordReview.bind(reader.conn.client);
    vi.spyOn(reader.conn.client, "recordReview").mockImplementation(async (id, report) => {
      detected.resume();
      await persist.waiting;
      return record(id, report);
    });
    const confirmation = submit();
    await posted.waiting;
    const field = step === "contract" ? "Owner_Key" : "СуммаДокумента";
    store[entity]!.at(-1)![field] = step === "contract" ? id(891) : 110;
    const inspection = reader.call(status, { operationId });
    await detected.waiting;
    reply.resume();
    // Исполнитель получил обычный ответ 1С, но проверка уже увидела расхождение.
    await Promise.race([confirmation, new Promise((resolve) => setTimeout(resolve, 50))]);
    persist.resume();
    for (const result of [
      await inspection,
      await confirmation,
      await submit(),
      await f.call(status, { operationId }),
    ]) {
      expect(result.isError).toBe(true);
      expect(result.structuredContent?.outcome).toBe("creation_conflict");
      expect(result.structuredContent?.differingFields).toContain(field);
    }
    expect(f.posts.map((p) => p.set)).toEqual([entity]);
  },
);
