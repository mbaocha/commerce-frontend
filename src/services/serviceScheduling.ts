/** Legacy service rows predate completionOperation. Explicit unknowns never grant scheduling. */
export function supportsAppointments(config: Record<string, unknown>): boolean {
  return config !== null && typeof config === 'object' && !Array.isArray(config)
    && (!Object.hasOwn(config, 'completionOperation') || config.completionOperation === 'appointment');
}
