import type * as React from 'react';

declare module 'sonner' {
  type ToastPosition = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';

  type ToasterProps = {
    position?: ToastPosition;
    richColors?: boolean;
    expand?: boolean;
    invert?: boolean;
    closeButton?: boolean;
  } & React.ComponentPropsWithoutRef<'div'>;

  export const Toaster: React.FC<ToasterProps>;

  type ToastOptions = {
    description?: React.ReactNode;
  };

  export const toast: {
    (message: string, options?: ToastOptions): void;
    success: (message: string, options?: ToastOptions) => void;
    error: (message: string, options?: ToastOptions) => void;
    warning: (message: string, options?: ToastOptions) => void;
    info: (message: string, options?: ToastOptions) => void;
  };
}
