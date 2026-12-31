import type { Zone } from './director';

type Face = { eyes: readonly number[]; mouth: readonly number[] };

// Zones refer to the unchanged Atelier torso stills for these five looks.
const faces: Record<string, Face> = {
  nika: { eyes: [197, 125, 133, 54], mouth: [250, 192, 55, 34] },
  rin: { eyes: [199, 125, 114, 71], mouth: [244, 196, 48, 36] },
  mira: { eyes: [199, 100, 116, 52], mouth: [249, 156, 45, 36] },
  yoruichi: { eyes: [241, 135, 100, 29], mouth: [272, 183, 42, 26] },
  storm: { eyes: [241, 135, 100, 29], mouth: [272, 183, 42, 26] },
};

export function hasGestureZones(look: string): boolean {
  return Object.hasOwn(faces, look);
}

export function gestureZone(look: string, x: number, y: number): Zone | undefined {
  if (!hasGestureZones(look)) return;
  const { eyes: [eyeX, eyeY, eyeWidth, eyeHeight], mouth: [mouthX, mouthY, mouthWidth, mouthHeight] } = faces[look];
  if (y >= eyeY - eyeHeight && y <= eyeY + eyeHeight * 0.14
      && x >= eyeX + eyeWidth * 0.23 && x <= eyeX + eyeWidth * 0.77) return 'head';
  const cheekHeight = Math.max(12, mouthHeight * 0.6);
  if (y >= mouthY - cheekHeight && y <= mouthY + cheekHeight
      && ((x >= mouthX - 22 && x < mouthX) || (x > mouthX + mouthWidth && x <= mouthX + mouthWidth + 22))) return 'cheek';
}
