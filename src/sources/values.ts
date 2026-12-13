// Readers for values that come out of JSON.parse: a source file is outside data, and a field
// that is missing or has another type than expected reads as "not there".

export type Rec = Record<string, unknown>;

export function rec(value: unknown): Rec | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Rec)
    : null;
}

export function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

export function num(value: unknown): number {
  return typeof value === 'number' ? value : 0;
}

export function recs(value: unknown): Rec[] {
  if (!Array.isArray(value)) return [];
  return value.map(rec).filter((item): item is Rec => item !== null);
}
