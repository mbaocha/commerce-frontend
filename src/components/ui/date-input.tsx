import * as React from 'react';
import { Input, type InputProps } from './input';
import { cn } from '@/utils/Helpers';

export type DateInputProps = Omit<InputProps, 'type'> & {
  value: string;
  onChange: (event: React.ChangeEvent<HTMLInputElement>) => void;
};

const DateInput = React.forwardRef<HTMLInputElement, DateInputProps>(
  ({ className, onClick, disabled, ...props }, ref) => {
    const handleInputClick = (e: React.MouseEvent<HTMLInputElement>) => {
      // Don't open picker if disabled
      if (disabled) {
        onClick?.(e);
        return;
      }
      // Ensure the date picker opens when clicking anywhere on the input
      const target = e.currentTarget as HTMLInputElement;
      // Use showPicker() API if available (modern browsers)
      if ('showPicker' in target && typeof (target as any).showPicker === 'function') {
        try {
          (target as any).showPicker();
        } catch (err) {
          // Fallback: just focus the input
          target.focus();
        }
      }
      // Call original onClick if provided
      onClick?.(e);
    };

    const handleIconClick = (e: React.MouseEvent<HTMLButtonElement>) => {
      e.preventDefault();
      e.stopPropagation();
      // Don't open picker if disabled
      if (disabled) {
        return;
      }
      const input = e.currentTarget.parentElement?.querySelector('input[type="date"]') as HTMLInputElement;
      if (input && !input.disabled) {
        input.focus();
        // Use showPicker() API if available
        if ('showPicker' in input && typeof (input as any).showPicker === 'function') {
          try {
            (input as any).showPicker();
          } catch (err) {
            // Fallback: focus and click
            input.focus();
            input.click();
          }
        } else {
          input.focus();
          input.click();
        }
      }
    };

    return (
      <div className="relative">
        <Input
          type="date"
          ref={ref}
          className={cn('text-sm', className)}
          onClick={handleInputClick}
          disabled={disabled}
          style={{ 
            position: 'relative',
            zIndex: 10,
            cursor: disabled ? 'not-allowed' : 'pointer'
          }}
          {...props}
        />
        {/* Clickable overlay button to trigger date picker */}
        {!disabled && (
          <button
            type="button"
            onClick={handleIconClick}
            className="absolute right-2 top-1/2 -translate-y-1/2 cursor-pointer rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
            aria-label="Open date picker"
            style={{ 
              pointerEvents: 'auto',
              zIndex: 20,
              background: 'transparent',
              border: 'none'
            }}
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <rect width="18" height="18" x="3" y="4" rx="2" ry="2" />
              <line x1="16" x2="16" y1="2" y2="6" />
              <line x1="8" x2="8" y1="2" y2="6" />
              <line x1="3" x2="21" y1="10" y2="10" />
            </svg>
          </button>
        )}
      </div>
    );
  },
);
DateInput.displayName = 'DateInput';

export { DateInput };

