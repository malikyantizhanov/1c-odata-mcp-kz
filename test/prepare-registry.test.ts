import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ServerContext } from "../src/context.js";
import { PREPARE_DOCUMENTS, prepareDocSpec, type ResolvedDraft } from "../src/core/prepare/registry.js";
import { createServer } from "../src/mcp/server.js";
import { HEADER_FROM, ROW_FROM } from "../src/odata/vocab.js";
import { KZ_FLOW_BY_SET } from "../src/tools/kz-flow.js";
import { quickInvoiceInput } from "../src/tools/quick-invoice.js";
import { quickSaleInput } from "../src/tools/quick-sale.js";
import { servicesReceiptInput } from "../src/tools/services-receipt.js";
import { baseStore, fake1C } from "./support/fake-1c.js";

/**
 * Реестр видов read.document.prepare_document: статическая целостность (поля, зависимости без циклов, уникальные
 * названия вида, документ есть в KZ_FLOW, инструмент записи зарегистрирован и принимает собранные аргументы) и —
 * с ONEC_METADATA_FILE — сверка реквизитов с настоящим $metadata (без файла проверка пропускается).
 */

/** Поля реестра, которых нет в словаре читаемого вида: это параметры инструментов записи. */
const TOOL_KEYS = new Set(["incoming_number", "incoming_date", "cost_article"]);

const SAMPLE: ResolvedDraft = {
  organization: "00000000-0000-4000-8000-000000000001",
  counterparty: "00000000-0000-4000-8000-000000000002",
  contract: "00000000-0000-4000-8000-000000000003",
  date: "2026-12-16",
  knp: "859",
  incomingNumber: "А-1",
  incomingDate: "2026-12-15",
  sampleRef: "00000000-0000-4000-8000-000000000300",
  expenseAccount: "7210",
  costArticle: "00000000-0000-4000-8000-000000000211",
  lines: [
    {
      ref: "00000000-0000-4000-8000-000000000004",
      quantity: 2,
      price: 100,
      vatRate: "16%",
      vatRateRef: "00000000-0000-4000-8000-000000000009",
    },
  ],
};

const SCHEMAS: Record<string, Record<string, z.ZodTypeAny>> = {
  "write.sales.quick_invoice": quickInvoiceInput,
  "write.sales.quick_sale": quickSaleInput,
  "write.purchase.create_services_receipt": servicesReceiptInput,
};

describe("реестр видов prepare_document", () => {
  it("у каждого поля — подпись, способ разбора и известное имя; зависимости — на существующие поля, без циклов", () => {
    for (const d of PREPARE_DOCUMENTS) {
      const all = [...d.header, ...d.rows.fields];
      const keys = new Set(all.map((f) => f.key));
      for (const f of all) {
        expect(f.label, `${d.kind}.${f.key}`).toBeTruthy();
        expect(f.resolver, `${d.kind}.${f.key}`).toBeTruthy();
        if (f.resolver === "catalog") expect(f.catalog, `${d.kind}.${f.key}`).toMatch(/^Catalog_/);
        const known = d.header.includes(f) ? HEADER_FROM[f.key] : ROW_FROM[f.key];
        expect(!!known || TOOL_KEYS.has(f.key), `${d.kind}.${f.key} нет в vocab`).toBe(true);
        for (const dep of f.dependsOn ?? []) expect(keys.has(dep), `${d.kind}.${f.key} → ${dep}`).toBe(true);
      }
      // циклов нет: топологическая сортировка проходит
      const left = new Map(all.map((f) => [f.key, new Set(f.dependsOn ?? [])]));
      while (left.size) {
        const free = [...left].filter(([, deps]) => [...deps].every((x) => !left.has(x)));
        expect(free.length, `${d.kind}: цикл зависимостей`).toBeGreaterThan(0);
        for (const [k] of free) left.delete(k);
      }
      expect(d.header.find((f) => f.key === "contract")?.contractKind).toBeTruthy();
    }
  });

  it("названия вида уникальны и разбираются; документ есть в справочнике КЗ", () => {
    const seen = new Map<string, string>();
    for (const d of PREPARE_DOCUMENTS) {
      expect(KZ_FLOW_BY_SET.has(d.entitySet), d.entitySet).toBe(true);
      expect(prepareDocSpec(d.kind)?.kind).toBe(d.kind);
      expect(prepareDocSpec(d.entitySet)?.kind).toBe(d.kind);
      for (const a of d.aliases) {
        expect(seen.get(a), `«${a}» у двух видов`).toBeUndefined();
        seen.set(a, d.kind);
        expect(prepareDocSpec(a)?.kind, a).toBe(d.kind);
      }
    }
    expect(prepareDocSpec("Счёт на оплату")?.kind).toBe("invoice");
    expect(prepareDocSpec("СчетНаОплатуПокупателю")?.kind).toBe("invoice");
    expect(prepareDocSpec("АКТ")?.kind).toBe("services_sale");
    expect(prepareDocSpec("Поступление услуг")?.kind).toBe("services_receipt");
    expect(prepareDocSpec("платёжка")).toBeUndefined();
  });

  it("инструмент записи зарегистрирован и принимает собранные аргументы", () => {
    const tools = new Set(
      Object.keys(
        (createServer(ServerContext.forConnection(fake1C().conn)) as unknown as { _registeredTools: object })
          ._registeredTools,
      ),
    );
    expect(tools.has("read.document.prepare_document")).toBe(true);
    for (const d of PREPARE_DOCUMENTS) {
      expect(tools.has(d.writeWith.tool), d.writeWith.tool).toBe(true);
      const schema = SCHEMAS[d.writeWith.tool]!;
      const args = d.writeWith.toArgs(SAMPLE);
      expect(() => z.object(schema).strict().parse(args), d.kind).not.toThrow();
      // без договора (будет создан) и без ставки — тоже
      const bare = d.writeWith.toArgs({
        ...SAMPLE,
        contract: undefined,
        lines: [{ ...SAMPLE.lines[0]!, vatRate: undefined, vatRateRef: undefined }],
      });
      expect(() => z.object(schema).strict().parse(bare), d.kind).not.toThrow();
    }
  });

  const FILE = process.env["ONEC_METADATA_FILE"];
  it.skipIf(!FILE)("реквизиты реестра есть в $metadata базы (ONEC_METADATA_FILE)", async () => {
    const f = fake1C({ store: baseStore(), metadataFile: FILE! });
    const meta = await f.conn.getMetadata();
    for (const d of PREPARE_DOCUMENTS) {
      const doc = meta.entities.get(d.entitySet)!;
      expect(doc, d.entitySet).toBeDefined();
      const header = new Set(doc.properties.map((p) => p.name));
      const rows = new Set(
        (meta.entities.get(`${d.entitySet}_${d.rows.table}`)?.properties ?? []).map((p) => p.name),
      );
      expect(header.has(d.rows.table), `${d.entitySet}.${d.rows.table}`).toBe(true);
      for (const fld of d.header) expect(header.has(fld.onec), `${d.entitySet}.${fld.onec}`).toBe(true);
      for (const fld of d.rows.fields)
        expect(rows.has(fld.onec), `${d.entitySet}_Услуги.${fld.onec}`).toBe(true);
      for (const k of Object.keys(d.fixed ?? {})) expect(header.has(k), `${d.entitySet}.${k}`).toBe(true);
    }
  });
});
