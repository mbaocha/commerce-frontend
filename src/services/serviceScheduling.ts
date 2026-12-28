/** Legacy service rows predate completionOperation. Explicit unknowns never grant scheduling. */
export function supportsAppointments(config: Record<string, unknown>): boolean {
  return config !== null && typeof config === 'object' && !Array.isArray(config)
    && (!Object.hasOwn(config, 'completionOperation') || config.completionOperation === 'appointment');
}

type CatalogueScheduling = { isActive?: boolean; supportsAppointments?: boolean; completionOperation?: unknown };

export function isAppointmentService(entry: CatalogueScheduling): boolean {
  return entry.isActive !== false && (entry.supportsAppointments
    ?? (entry.completionOperation === undefined || entry.completionOperation === 'appointment'));
}

export function isInformationOnlyCatalogue(entries: CatalogueScheduling[]): boolean {
  const active = entries.filter(entry => entry.isActive !== false);
  return active.length > 0 && active.every(entry => entry.completionOperation === 'information');
}
