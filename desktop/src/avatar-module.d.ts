declare module '*avatar3d.js' {
  export function createAvatar(host: HTMLElement, settings: {
    id: string; look?: string; hair: string; eyes: string; outfit: string; style: string;
    accessory: boolean; motion: boolean; level: number; score?: number;
  }): {
    update(settings: Parameters<typeof createAvatar>[1]): void;
    setMood(mood: string): void;
    destroy(): void;
  };
}
