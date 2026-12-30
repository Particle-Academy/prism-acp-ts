/**
 * ACP's context compaction, on the client's side. `compaction_update` and `compaction_summary_chunk` MUST NOT be sent to
 * a client that did not advertise `clientCapabilities.session.compaction`. The drivers send their updates always;
 * `AcpAgent` holds them back from such a client.
 */

/**
 * Whether `clientCapabilities` (the client's `initialize` params) advertises compaction updates. ACP: omitted or `null`
 * means not advertised; an object (`{}`) means supported. Anything else is not the schema's shape and reads as not
 * advertised.
 */
export function clientAcceptsCompactionUpdates(clientCapabilities: unknown): boolean {
  const session = isObject(clientCapabilities) ? clientCapabilities.session : undefined;
  return isObject(session) && isObject(session.compaction);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
