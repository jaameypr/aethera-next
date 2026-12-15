/**
 * A service's configuration as CloudNet takes it again (POST
 * service/create/serviceConfig of its REST API): what it gave, but for the
 * retries. A service without any says "0 of them" there, which the API
 * refuses with 400; it takes none named for none.
 */
export function asCloudnetTakesIt(configuration: Record<string, unknown>): Record<string, unknown> {
  const retries = (configuration.retryConfiguration as { maxRetries?: unknown } | null | undefined)?.maxRetries;
  return typeof retries === "number" && retries > 0 ? configuration : { ...configuration, retryConfiguration: null };
}
