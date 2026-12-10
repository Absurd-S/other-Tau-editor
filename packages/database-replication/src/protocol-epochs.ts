export function replicaReadProtocolEpochs(
  current: number | undefined = 1,
  previous: readonly number[] = []
): readonly number[] {
  if (!Array.isArray(previous)) throw new Error("REPLICA_PROTOCOL_EPOCH_INVALID");
  current ??= 1;
  if (
    current === undefined ||
    !Number.isSafeInteger(current) ||
    current < 1 ||
    new Set(previous).size !== previous.length ||
    previous.some(epoch => !Number.isSafeInteger(epoch) || epoch < 1 || epoch >= current)
  )
    throw new Error("REPLICA_PROTOCOL_EPOCH_INVALID");
  return [...previous, current].sort((left, right) => left - right);
}
