/**
 * Demo institutions are explicitly named so test-only operational behavior can
 * never accidentally apply to an ordinary partner record.
 */
export const isDemoInstitution = (record: { name: string }) => record.name.startsWith("Demo ");
