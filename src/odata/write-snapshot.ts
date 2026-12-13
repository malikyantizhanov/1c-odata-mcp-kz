import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { link, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { InputError } from "../errors.js";

/**
 * В журнале нужна точная команда, включая строки и ссылки. Не оставляем их открытым текстом
 * в JSON и не включаем в ошибки. Ключ принадлежит каталогу базы и переносится вместе с ним.
 */
export class WriteSnapshots {
  private readonly keyPath: string;

  constructor(directory: string) {
    this.keyPath = join(directory, ".snapshot-key");
  }

  private async key(): Promise<Buffer> {
    try {
      return await readFile(this.keyPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    // При одновременном старте процессов читатели увидят только полностью записанный ключ.
    const temporary = this.keyPath + "." + randomUUID() + ".tmp";
    try {
      await writeFile(temporary, randomBytes(32), { flag: "wx", mode: 0o600, flush: true });
      await link(temporary, this.keyPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    } finally {
      await rm(temporary, { force: true });
    }
    return readFile(this.keyPath);
  }

  async seal(label: string, value: object): Promise<string> {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", await this.key(), iv);
    cipher.setAAD(Buffer.from(label));
    const encrypted = cipher.update(JSON.stringify(value), "utf8");
    return Buffer.concat([iv, encrypted, cipher.final(), cipher.getAuthTag()]).toString("base64");
  }

  async read<T>(label: string, sealed: string): Promise<T> {
    try {
      const bytes = Buffer.from(sealed, "base64");
      const cipher = createDecipheriv("aes-256-gcm", await readFile(this.keyPath), bytes.subarray(0, 12));
      cipher.setAAD(Buffer.from(label));
      cipher.setAuthTag(bytes.subarray(-16));
      return JSON.parse(
        Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]).toString("utf8"),
      );
    } catch {
      throw new InputError(
        "Не удалось прочитать снимок команды. Восстановите журнал вместе с ключом и сверьте запись в 1С.",
      );
    }
  }
}
