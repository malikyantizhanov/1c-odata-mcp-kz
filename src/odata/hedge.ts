/**
 * Запасной запрос на чтение. Публикация 1С иногда молчит до конца таймаута, хотя тот же запрос, посланный рядом,
 * отвечает сразу: 24.12.2026 четыре чтения одного вызова ждали 25 с и прочитались за 0,3 с при повторе; на бою за 72 ч
 * так закончились 28 из 82 первых обрывов. Поэтому через afterMs тишины посылается второй такой же запрос, и берётся
 * первый ответ; проигравший отменяется. Дольше 6 с идут 0,5 % чтений. Только для чтения: запись не дублируется.
 */
export async function hedged<T>(
  start: (signal: AbortSignal) => Promise<T>,
  afterMs: number,
  outer?: AbortSignal | null,
  onHedge?: () => void,
): Promise<T> {
  const runs: AbortController[] = [];
  const run = (): Promise<{ value: T; own: AbortController }> => {
    const own = new AbortController();
    runs.push(own);
    return start(outer ? AbortSignal.any([outer, own.signal]) : own.signal).then((value) => ({ value, own }));
  };
  const first = run();
  let timer: NodeJS.Timeout | undefined;
  const silent = new Promise<"silent">((resolve) => {
    timer = setTimeout(() => resolve("silent"), afterMs);
  });
  try {
    // Ответ или ошибка до срока — как без запасного запроса: ошибку повторяет вызывающий.
    const early = await Promise.race([first, silent]);
    if (early !== "silent") return early.value;
    onHedge?.();
    const winner = await Promise.any([first, run()]).catch((e: AggregateError) => {
      throw e.errors[0];
    });
    for (const other of runs) if (other !== winner.own) other.abort();
    return winner.value;
  } finally {
    clearTimeout(timer);
  }
}
