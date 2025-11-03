import { AppConfig } from '@/utils/AppConfig';

export const Logo = (props: {
  isTextHidden?: boolean;
}) => (
  <div className="flex items-center text-xl font-semibold">
    <svg
      className="mr-2 size-10"
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 60 60"
      fill="none"
    >
      {/* Speech bubble with rounded corners and integrated tail pointing down-left */}
      <path
        d="M 10 5 A 5 5 0 0 1 15 5 L 45 5 A 5 5 0 0 1 50 10 L 50 40 A 5 5 0 0 1 45 45 L 10 45 L 5 55 L 15 50 Z"
        fill="currentColor"
        className="text-green-600 dark:text-green-400"
      />
      
      {/* Three dots for typing indicator (solid white) */}
      <g fill="white">
        <circle cx="22" cy="12" r="1.5" />
        <circle cx="28" cy="12" r="1.5" />
        <circle cx="34" cy="12" r="1.5" />
      </g>
      
      {/* Shopping cart icon inside speech bubble (white outline) */}
      <g stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" fill="none">
        {/* Cart basket (outline) */}
        <rect x="18" y="20" width="18" height="10" rx="1" />
        {/* Cart handle */}
        <path d="M22 20 L22 14 L30 14 L30 20" />
      </g>
      
      {/* Cart wheels (solid white) */}
      <g fill="white">
        <circle cx="20" cy="32" r="1.5" />
        <circle cx="34" cy="32" r="1.5" />
      </g>
    </svg>
    {!props.isTextHidden && (
      <span className="font-bold text-green-600 dark:text-green-400">DialogCart</span>
    )}
  </div>
);
