# Checkout Date Issue - Code Review

## Problem
The checkout date (`checkOutDate`) is correctly set during transformation but becomes `null` when the Edit Booking drawer opens.

## Evidence from Logs
- Transformation logs show `checkOutDate` is correctly set: `checkOutDate: Tue Nov 18 2025 11:00:00 GMT+0000`
- When drawer opens: `bookingCheckOutDate: null` and `bookingEndsAt: undefined`

---

## SECTION 1: Server-side - Database to DashboardBooking
**File:** `src/app/actions/dashboard.ts`  
**Lines:** 1877-1970

```typescript
function toDashboardBooking(row: any): DashboardBooking {
  const startsAt: Date = row.startsAt instanceof Date ? row.startsAt : new Date(row.startsAt ?? Date.now());
  const toDateOrNull = (value: unknown): Date | null => {
    if (!value) {
      return null;
    }
    const date = value instanceof Date ? value : new Date(value as string | number);
    return Number.isNaN(date.getTime()) ? null : date;
  };

  const metaRecord = (row.meta && typeof row.meta === 'object' && !Array.isArray(row.meta))
    ? row.meta as Record<string, unknown>
    : {};

  const asRecord = (value: unknown): Record<string, unknown> | null => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
    return null;
  };

  const checkInMeta = asRecord(metaRecord.checkIn);
  const checkOutMeta = asRecord(metaRecord.checkOut);

  const parseNumericLike = (value: unknown): string | null => {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value.toFixed(2);
    }
    if (typeof value === 'string' && value.trim() !== '') {
      return value;
    }
    return null;
  };

  const resolveString = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '')
    ? value
    : null;

  return {
    id: row.id,
    bookingType: row.bookingType ?? 'service',
    appointmentDate: new Date(startsAt),
    appointmentTime: formatTimeFromDate(startsAt),
    appointmentDatetime: new Date(startsAt),
    // Explicit check-in/check-out dates for dashboard/editor UIs
    checkInDate: startsAt,
    checkOutDate: (() => {
      const checkOutDate = toDateOrNull(row.endsAt);
      console.log('[toDashboardBooking] Checkout date mapping:', {
        bookingId: row.id,
        rawEndsAt: row.endsAt,
        endsAtType: typeof row.endsAt,
        endsAtInstance: row.endsAt instanceof Date,
        mappedCheckOutDate: checkOutDate,
        checkOutDateISO: checkOutDate?.toISOString(),
      });
      return checkOutDate;
    })(),
    totalAmount: row.totalAmount ?? '0',
    paidAmount: row.paidAmount ?? '0',
    balanceDue: row.balanceDue ?? '0',
    status: row.status ?? '',
    notes: row.notes ?? null,
    bookingCode: resolveString(row.bookingCode) ?? null,
    checkInAt: toDateOrNull(checkInMeta?.timestamp),
    checkOutAt: toDateOrNull(checkOutMeta?.timestamp),
    adults: typeof checkInMeta?.adults === 'number' ? checkInMeta.adults : null,
    children: typeof checkInMeta?.children === 'number' ? checkInMeta.children : null,
    guestNotes: resolveString(checkInMeta?.guestNotes) ?? null,
    idVerified: typeof checkInMeta?.idVerified === 'boolean' ? checkInMeta.idVerified : null,
    damageFees: parseNumericLike(checkOutMeta?.damageFees),
    damageDescription: resolveString(checkOutMeta?.damageDescription),
    finalNotes: resolveString(checkOutMeta?.finalNotes),
    meta: row.meta ?? null,
    createdBy: resolveString(row.createdBy) ?? null,
    updatedBy: resolveString(row.updatedBy) ?? null,
    createdAt: row.createdAt instanceof Date ? row.createdAt : (row.createdAt ? new Date(row.createdAt) : null),
    updatedAt: row.updatedAt instanceof Date ? row.updatedAt : (row.updatedAt ? new Date(row.updatedAt) : null),
    customer: {
      id: row.customerId,
      name: row.customerName ?? 'Unknown',
      email: row.customerEmail ?? null,
      phone: row.customerPhone ?? null,
    },
    service: {
      id: row.serviceId,
      name: row.serviceName ?? 'Unknown',
    },
    staff: {
      id: row.staffId ?? null,
      name: row.staffName ?? null,
    },
  };
}
```

**Key:** Lines 1923-1934 - Maps `endsAt` from database to `checkOutDate`. Logs confirm this works.

---

## SECTION 2: Client-side - DashboardBooking to SchedulerBooking Transformation
**File:** `src/features/business-dashboard/BusinessDashboard2.tsx`  
**Lines:** 1070-1229 (inside `mapBooking` function)

```typescript
      const roomLabel = resolveRoomLabel();
      // Prioritize booking.checkOutDate (from database endsAt) over manualDetails or meta
      // This ensures saved checkout dates are displayed correctly
      const scheduledCheckIn = booking.checkInDate ?? manualDetails?.checkIn ?? meta.reservedCheckIn ?? null;
      const scheduledCheckOut = booking.checkOutDate ?? manualDetails?.checkOut ?? meta.reservedCheckOut ?? (booking as any)?.endsAt ?? null;
      const checkInDate = tryParseDate(scheduledCheckIn);
      const checkOutDate = tryParseDate(scheduledCheckOut);
      
      // Log checkout date transformation for debugging
      console.log('[BusinessDashboard2] Checkout date transformation:', {
        bookingId: booking.id,
        bookingCheckOutDate: booking.checkOutDate,
        bookingCheckOutDateISO: booking.checkOutDate?.toISOString(),
        manualDetailsCheckOut: manualDetails?.checkOut,
        metaReservedCheckOut: meta.reservedCheckOut,
        bookingEndsAt: (booking as any)?.endsAt,
        scheduledCheckOut,
        finalCheckOutDate: checkOutDate,
        finalCheckOutDateISO: checkOutDate?.toISOString(),
      });
      const actualCheckIn = booking.checkInAt ?? manualDetails?.checkInAt ?? metaCheckIn?.timestamp ?? null;
      const actualCheckOut = booking.checkOutAt ?? manualDetails?.checkOutAt ?? metaCheckOut?.timestamp ?? null;
      // ... (status resolution, adults, children, etc.) ...

      const result: SchedulerBooking = {
        id: `${resolvedStatus}-${booking.id}`,
        bookingId: booking.id,
        start: safeStart,
        dateKey,
        dateLabel,
        timeLabel,
        groupKey: [
          safeStart.getFullYear(),
          safeStart.getMonth(),
          safeStart.getDate(),
          safeStart.getHours(),
          safeStart.getMinutes(),
        ].join('-'),
        status: resolvedStatus,
        bookingType,
        customerName: booking.customer?.name ?? 'Unknown',
        serviceName: booking.service?.name ?? 'Unknown',
        staffName: booking.staff?.name ?? null,
        paidAmount,
        totalAmount,
        balanceDue,
        source: manualDetails?.source ?? (booking as any)?.source ?? null,
        roomLabel,
        checkInDate,
        checkOutDate: (() => {
          // Ensure checkOutDate is set correctly - log for debugging
          const finalCheckOut = checkOutDate;
          if (bookingType === 'room') {
            console.log('[BusinessDashboard2] Assigning checkOutDate to SchedulerBooking:', {
              bookingId: booking.id,
              checkOutDateVariable: checkOutDate,
              checkOutDateVariableType: typeof checkOutDate,
              checkOutDateVariableISO: checkOutDate?.toISOString(),
              scheduledCheckOut,
              scheduledCheckOutType: typeof scheduledCheckOut,
            });
          }
          return finalCheckOut;
        })(),
        checkInAt: tryParseDate(actualCheckIn),
        checkOutAt: tryParseDate(actualCheckOut),
        adults,
        children,
        guestNotes,
        idVerified,
        damageFees: Number.isFinite(damageFees) && damageFees > 0 ? damageFees : null,
        damageDescription,
        finalNotes,
        extras,
        bookingCode: bookingReference,
        bookingReference,
        customerEmail: booking.customer?.email ?? null,
        customerPhone: booking.customer?.phone ?? null,
        bookedBy,
        endsAt: checkOutDate, // Include endsAt for consistency and fallback in EditBookingDrawer
        createdAt: tryParseDate((booking as any)?.createdAt ?? null),
      };
      
      // Log the final object to verify checkOutDate is set correctly
      if (bookingType === 'room') {
        console.log('[BusinessDashboard2] Final SchedulerBooking object for room booking:', {
          bookingId: result.bookingId,
          checkOutDate: result.checkOutDate,
          checkOutDateType: typeof result.checkOutDate,
          checkOutDateISO: result.checkOutDate?.toISOString(),
          checkOutDateValue: result.checkOutDate,
          endsAt: result.endsAt,
          endsAtISO: result.endsAt?.toISOString(),
          endsAtValue: result.endsAt,
          checkOutDateVariable: checkOutDate,
          checkOutDateVariableISO: checkOutDate?.toISOString(),
        });
      }
      
      return result;
```

**Key:** 
- Lines 1073-1076: Extracts `checkOutDate` from `booking.checkOutDate` or fallbacks
- Lines 1178-1192: Assigns `checkOutDate` to `SchedulerBooking` (with logging)
- Line 1208: Also sets `endsAt: checkOutDate` for fallback
- Lines 1212-1226: Logs final object - logs show `checkOutDate` IS set correctly here

---

## SECTION 3: Opening Edit Booking Modal
**File:** `src/features/business-dashboard/BusinessDashboard2.tsx`  
**Lines:** 3205-3270

```typescript
  const openEditBookingModal = useCallback((booking: SchedulerBooking) => {
    // Log booking data when opening edit modal
    console.log('[BusinessDashboard2] Opening edit booking modal:', {
      bookingId: booking.bookingId,
      bookingCheckOutDate: booking.checkOutDate,
      bookingCheckOutDateISO: booking.checkOutDate?.toISOString(),
      bookingEndsAt: booking.endsAt,
      bookingEndsAtISO: booking.endsAt?.toISOString(),
      checkOutDateType: typeof booking.checkOutDate,
      endsAtType: typeof booking.endsAt,
      fullBooking: booking,
    });
    
    // Look up the booking from dashboardData to ensure we have the correctly transformed booking
    // This fixes the issue where the booking object passed might be stale or missing checkOutDate
    let bookingToUse = booking;
    
    if (dashboardData) {
      // Find the booking in dashboardData and transform it
      const allBookings = [
        ...(dashboardData.upcomingAppointments ?? []),
        ...(dashboardData.completedAppointments ?? []),
        ...(dashboardData.cancellations ?? []).map((c: any) => c.appointment),
      ];
      const dashboardBooking = allBookings.find((b: any) => b.id === booking.bookingId);
      
      if (dashboardBooking) {
        // Transform the booking using the same logic as mapBooking
        const tryParseDate = (input: string | Date | null | undefined) => {
          if (!input) return null;
          const date = input instanceof Date ? input : new Date(input);
          return Number.isNaN(date.getTime()) ? null : date;
        };
        
        const freshCheckOutDate = tryParseDate(dashboardBooking.checkOutDate);
        
        console.log('[BusinessDashboard2] Found booking in dashboardData, updating checkOutDate:', {
          bookingId: booking.bookingId,
          freshCheckOutDate,
          freshCheckOutDateISO: freshCheckOutDate?.toISOString(),
          currentCheckOutDate: booking.checkOutDate,
          currentCheckOutDateISO: booking.checkOutDate?.toISOString(),
        });
        
        // Update the booking with the fresh checkOutDate
        bookingToUse = {
          ...booking,
          checkOutDate: freshCheckOutDate,
          endsAt: freshCheckOutDate,
        };
      }
    }
    
    // If checkOutDate is still null but endsAt is set, use endsAt as fallback
    if (!bookingToUse.checkOutDate && bookingToUse.endsAt) {
      console.log('[BusinessDashboard2] checkOutDate is null, using endsAt as fallback:', bookingToUse.endsAt);
      bookingToUse = { ...bookingToUse, checkOutDate: bookingToUse.endsAt };
    }
    
    // Only allow editing upcoming and checked_in bookings
    const normalizedStatus = bookingToUse.status.toLowerCase();
    if (normalizedStatus !== 'upcoming' && normalizedStatus !== 'pending' && normalizedStatus !== 'checked_in' && normalizedStatus !== 'checked-in') {
      return;
    }
    setEditBookingState({ open: true, booking: bookingToUse });
  }, [dashboardData]);
```

**Issue:** The booking object passed here has `checkOutDate: null` even though transformation sets it. Current fix attempts to look up from `dashboardData` but still doesn't work.

---

## SECTION 4: After Saving Booking
**File:** `src/features/business-dashboard/BusinessDashboard2.tsx`  
**Lines:** 3696-3737

```typescript
      // Refresh dashboard data
      const freshData = await getDashboardData();
      if (freshData.success && freshData.data) {
        setDashboardData(freshData.data);
        
        // Find the updated booking in the fresh data and update checkOutDate in editBookingState
        const allBookings = [
          ...(freshData.data.upcomingAppointments ?? []),
          ...(freshData.data.completedAppointments ?? []),
          ...(freshData.data.cancellations ?? []).map((c: any) => c.appointment),
        ];
        const updatedDashboardBooking = allBookings.find((b: any) => b.id === booking.bookingId);
        
        if (updatedDashboardBooking && editBookingState.open) {
          // Update checkOutDate from the fresh data
          const tryParseDate = (input: string | Date | null | undefined) => {
            if (!input) return null;
            const date = input instanceof Date ? input : new Date(input);
            return Number.isNaN(date.getTime()) ? null : date;
          };
          
          const freshCheckOutDate = tryParseDate(updatedDashboardBooking.checkOutDate);
          
          console.log('[BusinessDashboard2] After save, updating checkOutDate in editBookingState:', {
            bookingId: booking.bookingId,
            freshCheckOutDate,
            freshCheckOutDateISO: freshCheckOutDate?.toISOString(),
            currentCheckOutDate: booking.checkOutDate,
            currentCheckOutDateISO: booking.checkOutDate?.toISOString(),
          });
          
          // Update the booking in editBookingState with the fresh checkOutDate
          setEditBookingState(prev => ({
            ...prev,
            booking: prev.booking ? {
              ...prev.booking,
              checkOutDate: freshCheckOutDate,
              endsAt: freshCheckOutDate, // Also update endsAt for consistency
            } : null,
          }));
        }
      }
```

**Key:** After save, tries to update `checkOutDate` in `editBookingState` from fresh data.

---

## SECTION 5: EditBookingDrawer Initialization
**File:** `src/features/business-dashboard/components/EditBookingDrawer.tsx`  
**Lines:** 282-375

```typescript
  useEffect(() => {
    console.log('[EditBookingDrawer] useEffect triggered:', {
      isOpen,
      hasBooking: !!booking,
      bookingId: booking?.bookingId,
      bookingType: booking?.bookingType,
    });
    
    if (isOpen && booking) {
      // Get booking meta for additional data
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const bookingWithMeta = booking as any;
      const meta = (bookingWithMeta.meta ?? {}) as Record<string, unknown>;
      
      // Extract customer data
      setCustomerName(booking.customerName || '');
      setCustomerEmail(booking.customerEmail || '');
      const bookingPhone = booking.customerPhone || '';
      setCustomerPhone(bookingPhone);
      
      // ... (phone input initialization) ...

      // Extract service/room data
      if (booking.bookingType === 'service') {
        // ... (service booking logic) ...
      } else {
        setRoomType((booking.roomLabel || booking.serviceName || '').trim());
        // Extract dates
        if (booking.checkInDate) {
          const checkInDate = booking.checkInDate;
          setCheckIn(checkInDate.toISOString().split('T')[0] || '');
        } else if (booking.start) {
          setCheckIn(booking.start.toISOString().split('T')[0] || '');
        }
        // Log booking data for debugging checkout date
        console.log('[EditBookingDrawer] Initializing checkout date from booking:', {
          bookingId: booking.bookingId,
          bookingCheckOutDate: booking.checkOutDate,
          bookingCheckOutDateType: typeof booking.checkOutDate,
          bookingCheckOutDateISO: booking.checkOutDate?.toISOString?.(),
          bookingEndsAt: (booking as any)?.endsAt,
          bookingEndsAtType: typeof (booking as any)?.endsAt,
          bookingEndsAtISO: (booking as any)?.endsAt?.toISOString?.(),
          fullBooking: booking,
        });
        
        // Try to get checkout date from checkOutDate first, then endsAt as fallback
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const bookingWithData = booking as any;
        let checkOutDateToUse: Date | null = null;
        
        if (booking.checkOutDate) {
          checkOutDateToUse = booking.checkOutDate instanceof Date ? booking.checkOutDate : new Date(booking.checkOutDate);
        } else if (bookingWithData.endsAt) {
          checkOutDateToUse = bookingWithData.endsAt instanceof Date ? bookingWithData.endsAt : new Date(bookingWithData.endsAt);
        }
        
        if (checkOutDateToUse && !Number.isNaN(checkOutDateToUse.getTime())) {
          const dateString = checkOutDateToUse.toISOString().split('T')[0] || '';
          const source = booking.checkOutDate ? 'booking.checkOutDate' : 'booking.endsAt';
          console.log(`[EditBookingDrawer] Setting checkout from ${source}:`, dateString);
          setCheckOut(dateString);
        } else {
          console.log('[EditBookingDrawer] No valid checkout date found in booking.checkOutDate or booking.endsAt');
        }
        setAdults(booking.adults || 1);
        setChildren(booking.children || 0);
      }
      
      // ... (rest of initialization) ...
    }
  }, [isOpen, booking, phoneInput]);
```

**Key:** Lines 343-372 - Initializes checkout date from `booking.checkOutDate` or `booking.endsAt`. Logs show both are `null`/`undefined` when drawer opens.

---

## Summary

**The Problem:**
1. ✅ Database → `toDashboardBooking`: `checkOutDate` correctly mapped from `endsAt`
2. ✅ `mapBooking` transformation: `checkOutDate` correctly set in `SchedulerBooking` (logs confirm)
3. ❌ `openEditBookingModal`: Receives booking with `checkOutDate: null` (logs show this)
4. ❌ `EditBookingDrawer`: Receives booking with `checkOutDate: null` and `endsAt: undefined`

**The Question:**
Why is the booking object passed to `openEditBookingModal` missing `checkOutDate` when the transformation correctly sets it? Is there a reference/closure issue, or is the booking coming from a different source than `schedulerBookings`?

