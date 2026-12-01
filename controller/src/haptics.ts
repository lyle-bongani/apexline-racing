export const haptics = {
  vibrate(pattern: number | number[]): void {
    try {
      const hasActivation =
        typeof navigator !== 'undefined' &&
        ('userActivation' in navigator ? navigator.userActivation?.hasBeenActive : true);
      if (hasActivation && typeof navigator.vibrate === 'function') {
        navigator.vibrate(pattern);
      }
    } catch {
      // ignore unsupported environments
    }
  },
  steerTap(): void {
    this.vibrate(12);
  },
  boost(): void {
    this.vibrate([22, 18, 36]);
  },
  brake(): void {
    this.vibrate(28);
  },
  powerUpPickup(): void {
    this.vibrate([18, 24, 24]);
  },
  powerUpFire(): void {
    this.vibrate(45);
  },
  impact(): void {
    this.vibrate([40, 20, 40]);
  }
};
