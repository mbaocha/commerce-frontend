'use client';

import { createContext, useContext, useState } from 'react';

type Locator = { installation: string; origin: string; slot: string; revision: number; ordinal: number };
type Transition = { eligible: (source: Locator) => boolean; begin: (source: Locator) => void };
export const ReviewContext = createContext<Transition | null>(null);

export function ReviewEntry({ source }: { source: Locator }) {
  const transition = useContext(ReviewContext);
  const [failed, setFailed] = useState(false);
  function eligible() {
    try {
      return transition?.eligible(source) === true;
    } catch {
      return false;
    }
  }
  if (!eligible()) {
    return null;
  }
  return (
    <section aria-label="Appointment review">
      <p>Verify your identity separately to review the appointment. This step won’t book it.</p>
      <button
        type="button"
        onClick={(event) => {
          if (!event.isTrusted || !eligible()) {
            return;
          }
          try {
            transition?.begin(source);
          } catch {
            setFailed(true);
          }
        }}
      >
        Continue to secure review
      </button>
      {failed && <p role="status">Secure review is unavailable.</p>}
    </section>
  );
}
