import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ServerContext } from "../src/context.js";
import { PREPARE_DOCUMENTS } from "../src/core/prepare/registry.js";
import { probePrepare } from "../src/scripts/probe-prepare.js";
import {
  baseStore,
  BUYER,
  BIN,
  CONTRACT,
  fake1C,
  id,
  KZT,
  ORG,
  SERVICE,
  SERVICE_NAME,
} from "./support/fake-1c.js";

/**
 * Скрипт живой сверки probe-prepare на подставной 1С: только GET, журнал операций не меняется, в выводе — статусы,
 * проценты и время, без названий, сумм и GUID. Без READ_ONLY — отказ до единого запроса.
 */

function store() {
  const s = baseStore();
  s.Catalog_БанковскиеСчета![0]!.DeletionMark = false;
  const doc = (set: string, n: number, extra: Record<string, unknown> = {}) => ({
    Ref_Key: id(600 + n),
    Number: String(n).padStart(11, "0"),
    Date: `2026-11-${String(10 + n).padStart(2, "0")}T10:00:00`,
    Posted: true,
    DeletionMark: false,
    Организация_Key: ORG,
    Контрагент_Key: BUYER,
    ДоговорКонтрагента_Key: CONTRACT,
    ВалютаДокумента_Key: KZT,
    СуммаДокумента: 47000,
    Услуги: [{ LineNumber: "1", Номенклатура_Key: SERVICE, Количество: 1, Цена: 47000, Сумма: 47000 }],
    ...extra,
  });
  s.Document_СчетНаОплатуПокупателю = [doc("Document_СчетНаОплатуПокупателю", 1), doc("x", 2)];
  s.Document_РеализацияТоваровУслуг = [doc("x", 3, { ВидОперации: "Услуги" })];
  s.Document_ПоступлениеТоваровУслуг = [doc("x", 4, { ВидОперации: "Услуги" })];
  return s;
}

/** Метаданные как у живой базы: ссылки — Edm.Guid, табличная часть — коллекция строк, все реквизиты реестра. */
function entities(s: ReturnType<typeof store>) {
  const typed = (name: string) => ({
    name,
    ...(name.endsWith("_Key") ? { type: "Edm.Guid" } : name === "Date" ? { type: "Edm.DateTime" } : {}),
  });
  const out: Record<string, { entitySet: string; properties: Array<{ name: string; type?: string }> }> = {};
  for (const d of PREPARE_DOCUMENTS) {
    const first = s[d.entitySet]![0]!;
    const header = new Set([
      ...Object.keys(first).filter((k) => !Array.isArray(first[k])),
      ...d.header.map((f) => f.onec),
      ...Object.keys(d.fixed ?? {}),
    ]);
    const rows = new Set([
      ...Object.keys((first["Услуги"] as Array<Record<string, unknown>>)[0]!),
      ...d.rows.fields.map((f) => f.onec),
    ]);
    out[d.entitySet] = {
      entitySet: d.entitySet,
      properties: [
        ...[...header].map(typed),
        { name: "Услуги", type: `Collection(StandardODATA.${d.entitySet}_Услуги_RowType)` },
      ],
    };
    out[`${d.entitySet}_Услуги`] = { entitySet: `${d.entitySet}_Услуги`, properties: [...rows].map(typed) };
  }
  return out;
}

describe("probe-prepare", () => {
  it("сверка на READ_ONLY: только GET, журнал не меняется, в выводе нет названий, сумм и GUID", async () => {
    const s = store();
    const f = fake1C({ store: s, readOnly: true, entities: entities(s) });
    const out: string[] = [];
    const code = await probePrepare(ServerContext.forConnection(f.conn), {
      checkRegistry: true,
      docs: 5,
      out: (s) => out.push(s),
    });
    const text = out.join("\n");
    expect(code, text).toBe(0);
    expect(f.posts).toEqual([]);
    expect(f.patches).toEqual([]);
    expect(readdirSync(f.conn.behavior.writeJournalDir!)).toEqual([]);
    expect(text).toMatch(/✓ 8\. запросы к 1С: GET \d+/);
    expect(text).toMatch(/✓ 8\. журнал операций: 0 → 0/);
    expect(text).toMatch(/шапка Контрагент_Key \(обяз\.\): 100%/);
    expect(text).toMatch(/3\. БИН\/ИИН: found/);
    expect(text).toMatch(/4\. «тоо „пупки“»: not_found/);
    expect(text).toMatch(
      /9\. \*_Key по названию: Контрагент_Key — GUID, Номенклатура_Key — GUID; warnings: .*autocorrected/,
    );
    expect(text).toMatch(/шаг \| ожидание \| факт/);
    for (const secret of [BUYER, SERVICE, ORG, BIN, "TRADESPACE", SERVICE_NAME, "47000", "Aru Market"])
      expect(text, secret).not.toContain(secret);
  });

  it("без READ_ONLY — код 2, запросов к 1С нет", async () => {
    const f = fake1C({ store: store() });
    const out: string[] = [];
    expect(await probePrepare(ServerContext.forConnection(f.conn), { out: (s) => out.push(s) })).toBe(2);
    expect(out.join("\n")).toMatch(/READ_ONLY не включён/);
    expect(f.gets).toEqual([]);
  });
});
