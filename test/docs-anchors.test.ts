import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PROBLEM_CODES, PROBLEM_TYPE_BASE, problemDetails } from "../src/core/problem-details.js";
import { ProblemError } from "../src/errors.js";

/**
 * Ссылка `type` из problem+json открывает описание кода (PLAN2 PR 1): у каждого кода — `<a id="код">` в разделе
 * «Коды ошибок» docs/REST.md; коды из контракта для rag-buh (раздел 7) тоже описаны. Новый код без описания — тест
 * падает. Плюс метаданные пакета указывают на этот репозиторий (DECISIONS2 #1).
 */
const doc = readFileSync(new URL("../docs/REST.md", import.meta.url), "utf8");
const section = (title: RegExp) => {
  const start = doc.search(title);
  const next = doc.slice(start + 1).search(/\n## /);
  return next < 0 ? doc.slice(start) : doc.slice(start, start + 1 + next);
};
const anchors = [...doc.matchAll(/<a id="([a-z0-9_]+)"><\/a>/g)].map((m) => m[1]!);

describe("docs/REST.md: якоря кодов ошибок", () => {
  it("у каждого кода problem+json есть якорь; лишних и повторов нет", () => {
    const missing = PROBLEM_CODES.filter((c) => !anchors.includes(c));
    expect(missing, `нет описания в разделе «Коды ошибок»: ${missing.join(", ")}`).toEqual([]);
    expect(anchors.filter((a) => !PROBLEM_CODES.includes(a))).toEqual([]);
    expect(new Set(anchors).size).toBe(anchors.length);
  });

  it("якоря — в разделе «Коды ошибок», type ведёт на них", () => {
    const codes = section(/^## \d+\. Коды ошибок/m);
    for (const code of PROBLEM_CODES) expect(codes).toContain(`<a id="${code}"></a>`);
    const p = problemDetails(new ProblemError({ code: "document_posted", what: "x", status: 409 }));
    expect(p.type).toBe(`${PROBLEM_TYPE_BASE}document_posted`);
    expect(PROBLEM_TYPE_BASE).toMatch(/malikyantizhanov\/1c-odata-mcp-kz\/blob\/main\/docs\/REST\.md#$/);
  });

  it("коды ошибок контракта rag-buh (раздел 7) описаны в таблице", () => {
    // Пункты раздела 7 о кодах ошибок («Коды ошибок REST …», «*Коды ошибок записи* …») — все их коды.
    const items = section(/^## 7\. /m)
      .split(/\n(?=- |\d+\. )/)
      .filter((item) => /Коды ошибок/.test(item));
    const listed = items.flatMap((item) =>
      [...item.matchAll(/`([a-z]+(?:_[a-z0-9]+)+)`/g)].map((m) => m[1]!),
    );
    expect(listed.length).toBeGreaterThan(10);
    expect(listed.filter((c) => !anchors.includes(c))).toEqual([]);
  });
});

describe("метаданные пакета (DECISIONS2 #1)", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
  const repo = "github.com/malikyantizhanov/1c-odata-mcp-kz";

  it("repository / homepage / bugs / author — этот репозиторий; имя пакета прежнее", () => {
    expect(pkg.name).toBe("1c-odata-mcp");
    expect(pkg.repository.url).toContain(repo);
    expect(pkg.homepage).toContain(repo);
    expect(pkg.bugs.url).toContain(repo);
    expect(pkg.author).toBe("malikyantizhanov");
    for (const url of [manifest.repository.url, manifest.homepage, manifest.documentation, manifest.support])
      expect(url).toContain(repo);
    expect(manifest.author.name).toBe("malikyantizhanov");
    expect(JSON.stringify([pkg, manifest])).not.toContain("evilbruce666");
  });
});
