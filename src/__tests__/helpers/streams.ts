/** Reads a stream until it ends (true), or until `patience` is over (false). */
async function over(response: Response, patience: number): Promise<boolean> {
  const reader = response.body!.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const enough = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), patience)));
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), enough]);
      if (!next) return false;
      if (next.done) return true;
    }
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}

/** Whether the stream ends: waited for, as what ends it asks the database first. */
export const ends = (response: Response) => over(response, 5_000);

/** Whether the stream is still open after a moment. */
export const goesOn = async (response: Response) => !(await over(response, 250));
