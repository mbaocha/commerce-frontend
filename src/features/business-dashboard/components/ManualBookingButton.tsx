'use client';

import React from 'react';

import { cn } from '@/utils/Helpers';

type ManualBookingButtonProps = {
  onClick: () => void;
  className?: string;
  disabled?: boolean;
  variant?: 'primary' | 'ghost';
  icon?: React.ReactNode;
  children?: React.ReactNode;
};

export function ManualBookingButton({
  onClick,
  className,
  disabled = false,
  variant = 'primary',
  icon,
  children,
}: ManualBookingButtonProps) {
  const label = children ?? '+ Manual Booking';
  const iconNode = icon ?? (
    <span
      className={cn(
        'inline-flex size-4 items-center justify-center rounded-full text-xs font-semibold',
        variant === 'primary'
          ? 'bg-white/30 text-white'
          : 'bg-transparent text-current',
      )}
    >
      +
    </span>
  );

  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={cn(
        'inline-flex items-center gap-2 rounded-md px-3 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60',
        variant === 'primary'
          ? 'bg-[#2563EB] text-white shadow-sm hover:bg-[#1d4ed8]'
          : 'border border-gray-300 bg-white text-gray-700 hover:bg-gray-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100 dark:hover:bg-zinc-800',
        className,
      )}
    >
      {iconNode}
      <span>{label}</span>
    </button>
  );
}

