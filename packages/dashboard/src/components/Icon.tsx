export type IconName =
  | 'live'
  | 'playlist'
  | 'plugins'
  | 'automations'
  | 'walls'
  | 'settings'
  | 'power'
  | 'skip'
  | 'play'
  | 'refresh'
  | 'plus'
  | 'trash'
  | 'up'
  | 'down'
  | 'copy'
  | 'check'
  | 'lock'
  | 'logout'
  | 'search'
  | 'upload'
  | 'alert'
  | 'wifi'
  | 'chevron-down'
  | 'chevron-right'
  | 'back'
  | 'key';

export interface IconProps {
  readonly name: IconName;
  readonly size?: number;
  readonly className?: string;
}

export function Icon({ name, size = 16, className }: IconProps) {
  const shared = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.85,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    className,
    'aria-hidden': true,
  };

  switch (name) {
    case 'live':
      return (
        <svg {...shared}>
          <rect x="2" y="4" width="20" height="14" rx="2" />
          <path d="M8 21h8M12 18v3" />
          <circle cx="12" cy="11" r="2" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'playlist':
      return (
        <svg {...shared}>
          <path d="M4 6h12M4 12h12M4 18h8M17 15l4 3-4 3z" />
        </svg>
      );
    case 'plugins':
      return (
        <svg {...shared}>
          <rect x="3" y="3" width="7" height="7" rx="1.5" />
          <rect x="14" y="3" width="7" height="7" rx="1.5" />
          <rect x="3" y="14" width="7" height="7" rx="1.5" />
          <rect x="14" y="14" width="7" height="7" rx="1.5" />
        </svg>
      );
    case 'automations':
      return (
        <svg {...shared}>
          <path d="M13 2 4 14h7l-1 8 10-12h-7l0-8z" />
        </svg>
      );
    case 'walls':
      return (
        <svg {...shared}>
          <rect x="2" y="5" width="20" height="12" rx="1.5" />
          <path d="M6 9h2M11 9h2M16 9h2M6 13h2M11 13h2M16 13h2M9 20h6" />
        </svg>
      );
    case 'settings':
      return (
        <svg {...shared}>
          <path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1" />
          <circle cx="15" cy="6" r="2" />
          <circle cx="9" cy="12" r="2" />
          <circle cx="17" cy="18" r="2" />
        </svg>
      );
    case 'power':
      return (
        <svg {...shared}>
          <path d="M12 2v10M18.4 6.6a9 9 0 1 1-12.8 0" />
        </svg>
      );
    case 'skip':
      return (
        <svg {...shared}>
          <path d="m5 4 10 8-10 8V4zM19 5v14" />
        </svg>
      );
    case 'play':
      return (
        <svg {...shared}>
          <path d="m6 4 14 8-14 8V4z" />
        </svg>
      );
    case 'refresh':
      return (
        <svg {...shared}>
          <path d="M21 12a9 9 0 1 1-2.64-6.36L21 8M21 3v5h-5" />
        </svg>
      );
    case 'plus':
      return (
        <svg {...shared}>
          <path d="M12 5v14M5 12h14" />
        </svg>
      );
    case 'trash':
      return (
        <svg {...shared}>
          <path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v6M14 11v6" />
        </svg>
      );
    case 'up':
      return (
        <svg {...shared}>
          <path d="m18 15-6-6-6 6" />
        </svg>
      );
    case 'down':
      return (
        <svg {...shared}>
          <path d="m6 9 6 6 6-6" />
        </svg>
      );
    case 'copy':
      return (
        <svg {...shared}>
          <rect x="9" y="9" width="12" height="12" rx="2" />
          <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
        </svg>
      );
    case 'check':
      return (
        <svg {...shared}>
          <path d="M20 6 9 17l-5-5" />
        </svg>
      );
    case 'lock':
      return (
        <svg {...shared}>
          <rect x="4" y="11" width="16" height="10" rx="2" />
          <path d="M8 11V7a4 4 0 0 1 8 0v4" />
        </svg>
      );
    case 'logout':
      return (
        <svg {...shared}>
          <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9" />
        </svg>
      );
    case 'search':
      return (
        <svg {...shared}>
          <circle cx="11" cy="11" r="7" />
          <path d="m20 20-3.5-3.5" />
        </svg>
      );
    case 'upload':
      return (
        <svg {...shared}>
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M17 8l-5-5-5 5M12 3v12" />
        </svg>
      );
    case 'alert':
      return (
        <svg {...shared}>
          <path d="M12 9v4M12 17h.01" />
          <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
        </svg>
      );
    case 'wifi':
      return (
        <svg {...shared}>
          <path d="M5 12.55a11 11 0 0 1 14.08 0M1.42 9a16 16 0 0 1 21.16 0M8.53 16.11a6 6 0 0 1 6.95 0M12 20h.01" />
        </svg>
      );
    case 'chevron-down':
      return (
        <svg {...shared}>
          <path d="m6 9 6 6 6-6" />
        </svg>
      );
    case 'chevron-right':
      return (
        <svg {...shared}>
          <path d="m9 18 6-6-6-6" />
        </svg>
      );
    case 'back':
      return (
        <svg {...shared}>
          <path d="m15 18-6-6 6-6" />
        </svg>
      );
    case 'key':
      return (
        <svg {...shared}>
          <circle cx="8" cy="15" r="4" />
          <path d="m11 12 9-9M16 7l3 3" />
        </svg>
      );
  }
}
