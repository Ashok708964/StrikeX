import React from 'react';

interface StrikeXLogoProps {
  size?: 'xs' | 'sm' | 'md' | 'lg';
  showWordmark?: boolean;
  onDark?: boolean;
  className?: string;
}

export function StrikeXLogo({
  size = 'md',
  showWordmark = true,
  onDark = false,
  className = '',
}: StrikeXLogoProps) {
  const iconClass =
    size === 'xs'
      ? 'w-5 h-5'
      : size === 'sm'
        ? 'w-6 h-6'
        : size === 'lg'
          ? 'w-9 h-9'
          : 'w-7 h-7';
  const textClass =
    size === 'xs'
      ? 'text-[13px]'
      : size === 'sm'
        ? 'text-[15px]'
        : size === 'lg'
          ? 'text-xl'
          : 'text-lg';

  return (
    <span className={`inline-flex items-center gap-1.5 shrink-0 select-none ${className}`}>
      <svg
        viewBox="0 0 32 32"
        className={`${iconClass} shrink-0`}
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        aria-hidden="true"
      >
        <defs>
          <linearGradient id="sxBg" x1="2" y1="2" x2="30" y2="30" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#0F172A" />
            <stop offset="100%" stopColor="#1E293B" />
          </linearGradient>
          <linearGradient id="sxStrike" x1="7" y1="25" x2="25" y2="7" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#10B981" />
            <stop offset="100%" stopColor="#34D399" />
          </linearGradient>
          <linearGradient id="sxCross" x1="7" y1="7" x2="25" y2="25" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#60A5FA" />
            <stop offset="100%" stopColor="#6366F1" />
          </linearGradient>
        </defs>
        {/* Architectural rounded badge */}
        <rect x="1" y="1" width="30" height="30" rx="8" fill="url(#sxBg)" />
        <rect
          x="1.5"
          y="1.5"
          width="29"
          height="29"
          rx="7.5"
          stroke={onDark ? '#94A3B8' : '#334155'}
          strokeWidth="1"
          strokeOpacity={onDark ? '0.45' : '0.65'}
        />
        {/* Upper-left & lower-right cobalt cross facets */}
        <path
          d="M8.5 8.5L13.6 13.6L11.2 16L6.8 11.6C6.2 11 6.2 10 6.8 9.4L7.7 8.5C8 8.2 8.2 8.2 8.5 8.5Z"
          fill="url(#sxCross)"
        />
        <path
          d="M20.8 16L25.2 20.4C25.8 21 25.8 22 25.2 22.6L24.3 23.5C23.7 24.1 22.7 24.1 22.1 23.5L18.4 19.8L20.8 16Z"
          fill="url(#sxCross)"
        />
        {/* Primary upward emerald strike-bolt slash */}
        <path
          d="M8 23.8L17.4 13.8L14.8 13.8L23.9 7.8L18.4 16.6L20.8 16.6L11.1 24.4C10.3 25 9.1 24.9 8.4 24.2L8 23.8Z"
          fill="url(#sxStrike)"
        />
      </svg>
      {showWordmark && (
        <span
          className={`${textClass} font-bold tracking-tight whitespace-nowrap leading-none ${
            onDark ? 'text-white' : 'text-slate-900 dark:text-slate-100'
          }`}
        >
          Strike
          <span
            className={
              onDark ? 'text-emerald-300' : 'text-indigo-600 dark:text-indigo-400'
            }
          >
            X
          </span>
        </span>
      )}
    </span>
  );
}
