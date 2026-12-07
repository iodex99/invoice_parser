/** The Off Manual mark: a gradient tile with an invoice sheet. Decorative; the name is always next to it. */
export function BrandMark({ size = 30, id = "om-mark" }: { size?: number; id?: string }) {
  return (
    <svg className="brand-mark" width={size} height={size} viewBox="0 0 40 40" aria-hidden="true">
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#5b5ff0" />
          <stop offset="0.55" stopColor="#7c4dff" />
          <stop offset="1" stopColor="#c04cd8" />
        </linearGradient>
      </defs>
      <rect width="40" height="40" rx="11" fill={`url(#${id})`} />
      <path d="M13 9.5h10.5l5 5V30a1.5 1.5 0 0 1-1.5 1.5H13A1.5 1.5 0 0 1 11.5 30V11A1.5 1.5 0 0 1 13 9.5z" fill="#fff" opacity="0.96" />
      <path d="M23.5 9.5V14a1 1 0 0 0 1 1h4" fill="none" stroke="#c7c2ff" strokeWidth="1.4" />
      <path d="M15.5 19h9M15.5 22.5h9M15.5 26h5.5" stroke="#6d5cf0" strokeWidth="1.7" strokeLinecap="round" />
    </svg>
  );
}
