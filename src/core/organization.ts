import type { Connection } from "../context.js";
import { InputError, ProblemError } from "../errors.js";
import { listOrganizations, resolveOrganization, type Organization } from "../odata/orgs.js";

/**
 * Организация запроса (DECISIONS #7, план §8): явный параметр → заголовок X-Organization от бэкенда → единственная
 * организация базы. Несколько организаций и ничего не задано — 422 organization_required с перечнем (для записи и
 * там, где организация обязательна); для чтения списков без организации — отбора по ней нет.
 */

export interface RequestOrganization {
  organization?: Organization;
  /** Откуда взята: параметр, заголовок, единственная в базе; none — не задана (чтение по всем). */
  source: "param" | "header" | "single" | "none";
}

export async function requestOrganization(
  conn: Connection,
  opts: { explicit?: string | undefined; header?: string | undefined; required: boolean },
): Promise<RequestOrganization> {
  const given = opts.explicit?.trim() || opts.header?.trim();
  if (given) {
    try {
      return {
        organization: await resolveOrganization(conn, given),
        source: opts.explicit?.trim() ? "param" : "header",
      };
    } catch (e) {
      if (!(e instanceof InputError)) throw e;
      const all = await listOrganizations(conn).catch(() => []);
      throw new ProblemError({
        code: /несколько/.test(e.message) ? "ambiguous_reference" : "ref_not_found",
        what: e.message,
        param: opts.explicit?.trim() ? "organization" : "X-Organization",
        allowedValues: all.map((o) => o.name),
        details: {
          candidates: all.map((o) => ({ id: o.ref, name: o.name, ...(o.inn ? { bin: o.inn } : {}) })),
        },
        status: 422,
      });
    }
  }
  const all = await listOrganizations(conn);
  if (all.length === 1) return { organization: all[0]!, source: "single" };
  if (!opts.required) return { source: "none" };
  throw new ProblemError({
    code: "organization_required",
    what: `В базе ${all.length} организаций — не ясно, для какой выполнить запрос.`,
    hint: "Передайте заголовок X-Organization (id, БИН/ИИН или наименование) или параметр organization.",
    param: "organization",
    allowedValues: all.map((o) => o.name),
    details: { candidates: all.map((o) => ({ id: o.ref, name: o.name, ...(o.inn ? { bin: o.inn } : {}) })) },
    status: 422,
  });
}
