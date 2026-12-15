/**
 * Живой прогон записи на отдельной тестовой базе 1С: создание объектов РК (предпросмотр →
 * подтверждение → повтор с тем же operationId), правка строк документа, потерянный ответ
 * (создание и строки) со сверкой через write.operation.status. Все созданные объекты в конце
 * помечаются на удаление (физически не удаляются — это делается в 1С «Удалением помеченных»).
 *
 * Изменяет выбранную тестовую базу, поэтому запускается только явно:
 *   npm run test:live -- --db <имя базы> --yes [--slow]
 * --slow добавляет сценарий «правка не дошла» (проверяет через 2 минуты, что повтор не отправлен).
 * Журнал операций — во временном каталоге, рабочий журнал не трогается.
 * Код возврата 1 — если хоть один сценарий не прошёл.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env["ODATA_WRITE_JOURNAL_DIR"] = mkdtempSync(join(tmpdir(), "1c-odata-live-"));

type Json = Record<string, unknown>;
type Result = { err: boolean; sc: Json; text: string };
type Handler = (
  args: Json,
  extra: Json,
) => Promise<{
  isError?: boolean;
  structuredContent?: Json;
  content?: Array<{ type: string; text?: string }>;
}>;
type Tool = {
  inputSchema: { safeParse: (v: unknown) => { success: boolean; data?: Json; error?: unknown } };
  handler: Handler;
};

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const has = (name: string) => process.argv.includes(`--${name}`);
const line = (s = "") => process.stdout.write(`${s}\n`);

async function main(): Promise<number> {
  const db = arg("db");
  if (!db || !has("yes")) {
    line("Живой прогон пишет в базу 1С. Запуск: npm run test:live -- --db <имя базы> --yes [--slow]");
    return 2;
  }
  const { loadConfig } = await import("../config/env.js");
  const { ServerContext } = await import("../context.js");
  const { createServer } = await import("../mcp/server.js");
  const { ODataError } = await import("../odata/errors.js");
  const cfg = loadConfig();
  const ctx = new ServerContext(cfg);
  const conn = ctx.db(db);
  if (cfg.behavior.readOnly || !conn.cfg.writable) {
    line(
      `База "${db}" недоступна для записи: нужен WRITABLE для базы и не должен быть задан READ_ONLY=true.`,
    );
    return 2;
  }
  const tools = (createServer(ctx) as unknown as { _registeredTools: Record<string, Tool> })._registeredTools;
  const client = conn.client as unknown as {
    request: (...args: Parameters<typeof conn.client.request>) => Promise<unknown>;
    getEntity: (path: string) => Promise<Json>;
    getCollection: (path: string) => Promise<{ value: Json[] }>;
  };

  const run = async (name: string, a: Json): Promise<Result> => {
    const tool = tools[name];
    if (!tool) return { err: true, sc: {}, text: `нет инструмента ${name}` };
    const parsed = tool.inputSchema.safeParse({ database: db, ...a });
    if (!parsed.success)
      return { err: true, sc: {}, text: `входные данные: ${JSON.stringify(parsed.error)}` };
    const r = await tool.handler(parsed.data!, {});
    const sc = r.structuredContent ?? {};
    return {
      err: !!r.isError || sc.outcome === "outcome_unknown" || sc.outcome === "applied_with_conflict",
      sc,
      text: r.content?.[0]?.text ?? "",
    };
  };

  const made: Array<[string, string]> = [];
  const rows: Array<[string, boolean, string]> = [];
  const check = (name: string, ok: boolean, detail = "") => rows.push([name, ok, detail]);

  /** Предпросмотр → подтверждение → повтор: одна запись, повтор отвечает из журнала той же ссылкой. */
  async function flow(name: string, a: Json, label = name): Promise<Json | undefined> {
    const p = await run(name, { ...a, confirm: false });
    if (p.err || typeof p.sc["operationId"] !== "string")
      return void check(label, false, `предпросмотр: ${p.text.slice(0, 160)}`);
    const operationId = p.sc["operationId"];
    const c1 = await run(name, { ...a, confirm: true, operationId });
    if (c1.err) return void check(label, false, `подтверждение: ${c1.text.slice(0, 160)}`);
    const ref = String(c1.sc["ref"]);
    made.push([String(c1.sc["entitySet"]), ref]);
    const c2 = await run(name, { ...a, confirm: true, operationId });
    const replayOk = c2.sc["replayed"] === true && c2.sc["ref"] === ref;
    const stableKey = /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-/i.test(ref);
    check(
      label,
      replayOk && stableKey,
      `${c1.sc["entitySet"]} ${ref.slice(0, 8)}${replayOk ? "" : " ПОВТОР НЕ ИЗ ЖУРНАЛА"}${stableKey ? "" : " Ref_Key не UUIDv8"}`,
    );
    return c1.sc;
  }

  /** Подменяет HTTP-запросы метода: after — ответ 1С «потерян» после отправки, before — запрос не ушёл. */
  const origRequest = client.request.bind(client);
  const lose = (method: string, when: "after" | "before") => {
    client.request = async (path, m, body, tag) => {
      if (m === method && when === "before")
        throw new ODataError({ kind: "timeout", message: "имитация: запрос не ушёл" });
      const r = await origRequest(path, m, body, tag);
      if (m === method) throw new ODataError({ kind: "timeout", message: "имитация: ответ потерян" });
      return r;
    };
  };
  const restore = () => {
    client.request = origRequest;
  };
  const tag = `ZZ-TEST live ${new Date().toISOString().slice(0, 16)} (удалить)`;
  line(`Живой прогон записи: база "${db}", метка объектов «${tag}»`);

  // --- фикстуры и создание объектов РК
  const cp = await flow("write.counterparty.create_counterparty", { name: `${tag} контрагент` });
  const goods = await flow("write.catalog.create_nomenclature", { name: `${tag} товар` });
  if (!cp || !goods) {
    line("Не удалось создать контрагента/номенклатуру — дальше не идём.");
  } else {
    const cpRef = String(cp["ref"]);
    const gRef = String(goods["ref"]);
    const L = [{ nomenclatureRef: gRef, quantity: 1, price: 100, vatRate: "без НДС" }];
    await flow("write.catalog.create_contract", { counterpartyRef: cpRef, kind: "СПокупателем" });
    await flow(
      "write.catalog.create_contract",
      { counterpartyRef: cpRef, kind: "СПоставщиком" },
      "write.catalog.create_contract (поставщик)",
    );
    const inv = await flow("write.sales.create_invoice", { counterpartyRef: cpRef, lines: L });
    await flow("write.counterparty.create_contact_person", { ownerRef: cpRef, name: `${tag} лицо` });
    await flow("write.entity.create_folder", { name: `${tag} папка` });
    if (inv)
      await flow("write.document.copy_document", {
        entitySet: String(inv["entitySet"]),
        ref: String(inv["ref"]),
      });

    // --- создание: ответ потерян → сверка по Ref_Key → повтор из журнала
    {
      const a = { name: `${tag} потерянный ответ` };
      const p = await run("write.counterparty.create_counterparty", { ...a, confirm: false });
      const operationId = p.sc["operationId"];
      lose("POST", "after");
      const c1 = await run("write.counterparty.create_counterparty", { ...a, confirm: true, operationId });
      restore();
      const st = await run("write.operation.status", { operationId });
      const c3 = await run("write.counterparty.create_counterparty", { ...a, confirm: true, operationId });
      if (typeof st.sc["ref"] === "string") made.push(["Catalog_Контрагенты", st.sc["ref"]]);
      const found = await client.getCollection(
        `Catalog_Контрагенты?$format=json&$select=Ref_Key&$filter=${encodeURIComponent(`Description eq '${a.name}'`)}`,
      );
      check(
        "создание: потерянный ответ → сверка по Ref_Key",
        !c1.err &&
          c1.sc.reconciled === true &&
          st.sc["status"] === "succeeded" &&
          c1.sc.ref === st.sc.ref &&
          c3.sc["replayed"] === true &&
          found.value.length === 1,
        `статус ${String(st.sc["status"])}, в 1С объектов: ${found.value.length}`,
      );
    }

    // --- строки документа
    if (inv) {
      const DOC = String(inv["entitySet"]);
      const ref = String(inv["ref"]);
      const count = async () =>
        ((await client.getEntity(`${DOC}(guid'${ref}')?$format=json&$select=Товары`))["Товары"] as unknown[])
          .length;
      const edit = "write.document.update_document";
      const editRows = (count: number, append: boolean) => {
        const rows: Json[] = Array.from({ length: count }, (_, i) => ({ LineNumber: i + 1 }));
        if (append) rows.push({ Номенклатура_Key: gRef, Количество: 2, Цена: 50, Сумма: 100 });
        else rows.shift();
        return {
          entitySet: DOC,
          ref,
          fields: { СуммаДокумента: 100 * rows.length },
          tables: { Товары: rows },
        };
      };
      const n0 = await count();
      let add = editRows(n0, true);
      let p = await run(edit, { ...add, confirm: false });
      let operationId = p.sc["operationId"];
      await run(edit, { ...add, confirm: true, operationId });
      const r2 = await run(edit, { ...add, confirm: true, operationId });
      const n1 = await count();
      check(
        "строка: добавление + повтор",
        r2.sc["replayed"] === true && n1 === n0 + 1,
        `строк ${n0} → ${n1}`,
      );

      add = editRows(n1, true);
      p = await run(edit, { ...add, confirm: false });
      operationId = p.sc["operationId"];
      lose("PATCH", "after");
      const added = await run(edit, { ...add, confirm: true, operationId });
      restore();
      const st = await run("write.operation.status", { operationId });
      const r3 = await run(edit, { ...add, confirm: true, operationId });
      const n2 = await count();
      check(
        "строка: потерянный ответ → сверка версии и полей",
        added.sc.outcome === "applied" &&
          added.sc.reconciled === true &&
          st.sc["status"] === "succeeded" &&
          r3.sc["replayed"] === true &&
          n2 === n1 + 1,
        `статус ${String(st.sc["status"])}, строк ${n1} → ${n2}`,
      );

      let rem = editRows(n2, false);
      p = await run(edit, { ...rem, confirm: false });
      operationId = p.sc["operationId"];
      lose("PATCH", "after");
      const removed = await run(edit, {
        ...rem,
        confirm: true,
        operationId,
      });
      restore();
      const replay = await run(edit, { ...rem, confirm: true, operationId });
      const stRem = await run("write.operation.status", { operationId });
      const n3 = await count();
      check(
        "строка: удаление, потерянный ответ",
        removed.sc.outcome === "applied" &&
          removed.sc.reconciled === true &&
          replay.sc.replayed === true &&
          stRem.sc["status"] === "succeeded" &&
          n3 === n2 - 1,
        `статус ${String(stRem.sc["status"])}, строк ${n2} → ${n3}`,
      );

      if (has("slow")) {
        rem = editRows(n3, false);
        p = await run(edit, { ...rem, confirm: false });
        operationId = p.sc["operationId"];
        lose("PATCH", "before");
        await run(edit, { ...rem, confirm: true, operationId });
        restore();
        const early = await run("write.operation.status", { operationId });
        line("  … ждём 2 минуты для сценария «правка не дошла»");
        await new Promise((r) => setTimeout(r, 125_000));
        const late = await run("write.operation.status", { operationId });
        const again = await run(edit, {
          ...rem,
          confirm: true,
          operationId,
        });
        check(
          "строка: неподтверждённая правка не повторяется",
          early.sc["status"] === "outcome_unknown" &&
            late.sc["status"] === "outcome_unknown" &&
            again.sc.outcome === "outcome_unknown" &&
            (await count()) === n3,
          `статус ${String(early.sc["status"])} → ${String(late.sc["status"])}`,
        );
      }
    }
  }

  // --- уборка: сначала документы, потом справочники
  made.sort(([a], [b]) => Number(b.startsWith("Document_")) - Number(a.startsWith("Document_")));
  let cleaned = 0;
  for (const [entitySet, ref] of made) {
    const r = await run("write.entity.mark_for_deletion", { entitySet, ref, mark: true, confirm: true });
    if (!r.err) cleaned++;
  }

  line();
  for (const [name, ok, detail] of rows) line(`${ok ? "✓" : "✗"} ${name.padEnd(52)} ${detail}`);
  const failed = rows.filter(([, ok]) => !ok).length;
  line();
  line(
    `Итог: ${rows.length - failed} из ${rows.length} прошли; помечено на удаление ${cleaned} из ${made.length}.`,
  );
  return failed === 0 && cleaned === made.length ? 0 : 1;
}

main()
  .then((code) => process.exit(code))
  .catch((e: unknown) => {
    process.stderr.write(`${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
    process.exit(1);
  });
