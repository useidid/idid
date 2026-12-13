interface IdidLogoProps {
  size?: number;
  theme?: 'light' | 'dark';
}

const PALETTES = {
  light: {
    c1: '#18181B',
    c2: '#2563EB',
  },
  dark: {
    c1: '#F4F4F6',
    c2: '#60A5FA',
  },
} as const;

/**
 * Form A: Borderless pure-2D minimalist Bauhaus "dot · line · circle" symbol.
 * Left: charcoal dot + vertical line (`i`). Right: clear blue dot + open circle (`d`).
 */
export function IdidLogo({ size = 18, theme = 'light' }: IdidLogoProps) {
  const pal = PALETTES[theme];
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      data-logo="bauhaus-dlc"
      aria-hidden="true"
      style={{ display: 'block', flexShrink: 0 }}
    >
      <circle cx="8.2" cy="7.6" r="2.6" fill={pal.c1} />
      <rect x="5.8" y="13.6" width="4.8" height="12.6" rx="2.4" fill={pal.c1} />
      <circle cx="20.6" cy="7.6" r="2.6" fill={pal.c2} />
      <circle cx="20.6" cy="19.9" r="4.8" stroke={pal.c2} strokeWidth="3.0" />
    </svg>
  );
}

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

/** Renders the exact borderless Bauhaus "dot · line · circle" mark onto a 2D canvas for ShareCard PNG export. */
export function drawIdidLogoOnCanvas(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  size: number,
  theme: 'light' | 'dark',
): void {
  const pal = PALETTES[theme];
  const scale = size / 32;

  ctx.save();
  ctx.translate(x, y);
  ctx.scale(scale, scale);

  // Left: dot + pill stem (c1)
  ctx.fillStyle = pal.c1;
  ctx.beginPath();
  ctx.arc(8.2, 7.6, 2.6, 0, Math.PI * 2);
  ctx.fill();
  drawRoundedRectPath(ctx, 5.8, 13.6, 4.8, 12.6, 2.4);
  ctx.fill();

  // Right: dot + open ring (c2)
  ctx.fillStyle = pal.c2;
  ctx.strokeStyle = pal.c2;
  ctx.beginPath();
  ctx.arc(20.6, 7.6, 2.6, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.arc(20.6, 19.9, 4.8, 0, Math.PI * 2);
  ctx.lineWidth = 3.0;
  ctx.stroke();

  ctx.restore();
}
