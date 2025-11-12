import * as React from 'react';

declare module 'sonner' {
  type ToastPosition = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';

  interface ToasterProps extends React.ComponentPropsWithoutRef<'div'> {
    position?: ToastPosition;
    richColors?: boolean;
    expand?: boolean;
    invert?: boolean;
    closeButton?: boolean;
  }

  export const Toaster: React.FC<ToasterProps>;

  type ToastOptions = {
    description?: React.ReactNode;
  };

  export const toast: {
    (message: string, options?: ToastOptions): void;
    success(message: string, options?: ToastOptions): void;
    error(message: string, options?: ToastOptions): void;
    warning(message: string, options?: ToastOptions): void;
    info(message: string, options?: ToastOptions): void;
  };
}


