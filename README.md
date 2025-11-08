# DialogCart

DialogCart is an AI-powered SaaS platform that enables small and mid-sized service businesses—such as salons, clinics, barbershops, and spas—to digitize their operations by offering a smart WhatsApp-based interface where customers can discover services, ask questions, book appointments, and make secure payments, while business owners manage staff availability, service listings, and customer interactions from an easy-to-use dashboard.




cancellation workflow
Here’s a concise, end-to-end summary of the cancellation workflow 👇

🧩 1️⃣ User Initiates Cancellation


User (via WhatsApp or dashboard) requests to cancel a booking — could be room or service.


System identifies the booking by booking_id and booking_type.



🧩 2️⃣ Validation & Policy Check


System checks if cancellation is allowed:


status must not be completed or already cancelled.


Optional: verify against business rules (e.g., no cancellation within 24h).




If allowed, system calculates refund (full, partial, or none) based on configuration.



🧩 3️⃣ Record Cancellation


Create record in cancellations table:


booking_id, booking_type


cancellation_type (e.g., “user_initiated”)


refund_amount, refund_status (pending or not_applicable)


cancelled_at = NOW()





🧩 4️⃣ Update Booking Status


Update original booking (appointments, service_bookings, or room_reservations) → status = 'cancelled'.



🧩 5️⃣ Refund Handling


If refund_amount > 0:


Mark refund_status = 'pending' initially.


Later, when admin processes refund manually (via Stripe dashboard or cash), update to:


refund_status = 'processed'


processed_at = NOW()







🧩 6️⃣ Response
Example JSON response:
{
  "success": true,
  "booking_code": "BKG-9823",
  "status": "cancelled",
  "refund_amount": 20.00,
  "refund_status": "pending",
  "message": "Booking cancelled. Refund of £20 pending processing."
}


✅ In short:

User cancels → system validates → logs cancellation → updates booking → flags refund for processing.

Would you like me to give you the AI prompt for implementing this endpoint (using your current DB schema)?