type GraphWireProps = {
  /** Its curve (`wirePath`). */
  d: string;
  color?: string;
  chosen?: boolean;
  dashed?: boolean;
  opacity?: number;
  /** Makes it something to tap, along a band wider than the line. */
  onClick?: () => void;
};

/** One wire of a graph. */
export function GraphWire({ d, color = 'var(--mantine-color-dimmed)', chosen, dashed, opacity, onClick }: GraphWireProps) {
  return (
    <g opacity={opacity}>
      <path d={d} fill='none' stroke={chosen ? 'var(--mantine-primary-color-filled)' : color} strokeWidth={chosen ? 3 : 2} strokeDasharray={dashed ? '6 4' : undefined} />
      {onClick && <path d={d} data-pan-ignore='' fill='none' stroke='transparent' strokeWidth={14} style={{ pointerEvents: 'stroke', cursor: 'pointer' }} onClick={onClick} />}
    </g>
  );
}
