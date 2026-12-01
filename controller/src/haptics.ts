export const haptics = {
  vibrate(pattern: number | number[]): void {
    try {
      if (typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') {
        return;
      }
      if ('userActivation' in navigator && !navigator.userActivation?.hasBeenActive) {
        return;
      }
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      navigator.vibrate(pattern);
    } catch {
      // ignore unsupported environments
    }
  },
  steerTap(): void {
    this.vibrate(10);
  },
  boost(): void {
    this.vibrate([16, 20, 42]);
  },
  brake(): void {
    this.vibrate([24, 16, 18]);
  },
  powerUpPickup(): void {
    this.vibrate([14, 26, 16, 26, 28]);
  },
  powerUpFire(): void {
    this.vibrate([52, 18, 18]);
  },
  impact(): void {
    this.vibrate([55, 22, 48, 18, 26]);
  }
};
