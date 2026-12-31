export function LabMark() {
  return (
    <svg viewBox="0 0 36 36" width="36" height="36" className="lab-mark" fill="none" aria-hidden="true">
      <path
        d="M9 6h18a5 5 0 0 1 5 5v11a5 5 0 0 1-5 5h-9l-7.6 4.7V27H9a5 5 0 0 1-5-5V11a5 5 0 0 1 5-5Z"
        fill="white"
      />
      <path
        d="M8 17h5l2.3-5.5L19 22l3-8 1.5 3H28"
        stroke="currentColor"
        strokeWidth="2.25"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function SignalArt() {
  return (
    <svg className="signal-art" aria-hidden="true" viewBox="0 0 480 242" fill="none">
      {Array.from({ length: 23 }, (_, i) => (
        <path
          key={i}
          d={`M-8 ${111 + i * 3} Q 80 ${74 + i * 5} 149 ${133 + i * 2} T 278 ${113 - i * 3} T 488 ${90 + i * 6}`}
          stroke="currentColor"
          opacity={0.13 + (i % 6) * 0.075}
        />
      ))}
      <path d="M-8 127Q 80 99 149 143T 278 98T 488 120" stroke="currentColor" strokeWidth="2" />
      {[
        [62, 119],
        [149, 143],
        [278, 98],
        [424, 76],
      ].map(([cx, cy]) => (
        <g key={cx}>
          <circle cx={cx} cy={cy} r="12" fill="currentColor" opacity=".12" />
          <circle cx={cx} cy={cy} r="4.5" fill="currentColor" />
        </g>
      ))}
    </svg>
  );
}
