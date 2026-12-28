export function catalogueServiceConfig(fields: {
  price: string;
  duration: string;
  details: string;
  reservationFee: string;
  category?: unknown;
}) {
  return {
    price: Number.parseFloat(fields.price) || 0,
    durationMinutes: Number.parseInt(fields.duration, 10) || 0,
    details: fields.details.trim(),
    reservationFee: Number.parseFloat(fields.reservationFee) || 0,
    category: fields.category,
  };
}
