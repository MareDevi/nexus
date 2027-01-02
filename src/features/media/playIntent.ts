export class PlayIntentGate {
  private current = 0;

  next(): number {
    this.current += 1;
    return this.current;
  }

  invalidate(): void {
    this.current += 1;
  }

  isCurrent(intent: number): boolean {
    return intent === this.current;
  }
}
