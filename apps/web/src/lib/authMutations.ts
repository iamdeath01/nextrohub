/** Serializes cookie-changing auth requests and commits only the newest request. */
export class AuthMutationQueue {
  private revision = 0;
  private tail: Promise<void> = Promise.resolve();
  private pending = 0;

  captureRead(): number | null {
    return this.pending === 0 ? this.revision : null;
  }

  isCurrent(revision: number | null): revision is number {
    return revision !== null && revision === this.revision;
  }

  enqueue<T>(
    operation: () => Promise<T>,
    commit: (value: T) => void,
    settled?: () => void,
  ): Promise<T> {
    this.revision += 1;
    const revision = this.revision;
    this.pending += 1;
    const run = this.tail.then(async () => {
      try {
        const value = await operation();
        if (revision === this.revision) commit(value);
        return value;
      } finally {
        if (revision === this.revision) settled?.();
      }
    });
    this.tail = run.then(() => undefined, () => undefined);
    return run.finally(() => { this.pending -= 1; });
  }

  async enqueueWithReconcile<T>(
    operation: () => Promise<T>,
    commit: (value: T) => void,
    reconcile: () => Promise<void>,
    settled?: () => void,
  ): Promise<T> {
    try {
      return await this.enqueue(operation, commit, settled);
    } catch (cause) {
      // A failed newer login/logout may have superseded an earlier successful
      // cookie change. Re-read the server's actual cookie identity after the
      // queue drains before exposing the failure to the caller.
      await reconcile();
      throw cause;
    }
  }
}
