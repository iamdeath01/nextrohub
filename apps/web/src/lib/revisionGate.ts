/** Rejects async responses that belong to an older auth identity or request. */
export class RevisionGate {
  private revision = 0;

  capture() { return this.revision; }
  invalidate() { this.revision += 1; }
  isCurrent(revision: number) { return revision === this.revision; }
}
