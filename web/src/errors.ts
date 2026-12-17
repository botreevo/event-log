import { BaseError, ContractFunctionRevertedError } from 'viem';
import { wei } from './format';

/** A sentence a person can act on, from whatever viem or a wallet threw. */
export function explain(e: unknown): string {
  if (e instanceof BaseError) {
    const rev = e.walk((x) => x instanceof ContractFunctionRevertedError);
    if (rev instanceof ContractFunctionRevertedError) {
      const name = rev.data?.errorName;
      const args = (rev.data?.args ?? []) as unknown[];
      switch (name) {
        case 'UnknownStream':
          return 'This stream does not exist on this chain.';
        case 'InvalidConfig':
          return 'The contract rejected this config: target, doubling bytes and initial price must be nonzero, and overhead at least 16.';
        case 'EmptyBatch':
          return 'Nothing to append: the batch is empty.';
        case 'CapacityOverflow':
          return 'The message is too large for this stream to account for.';
        case 'FeeOverflow':
          return 'The stream is too congested: this append would push the price past its cap. Wait for the backlog to drain, or send less.';
        case 'InsufficientFee':
          return `The congestion fee rose to ${wei(args[0] as bigint)} but only ${wei(args[1] as bigint)} was sent. Try again.`;
        case 'TransferFailed':
          return 'The contract could not pay out (fee transfer or refund failed).';
      }
      if (name) return `The contract reverted with ${name}.`;
      return rev.shortMessage;
    }
    const rejected = e.walk((x) => (x as { code?: number }).code === 4001);
    if (rejected && (rejected as { code?: number }).code === 4001) return 'Rejected in the wallet.';
    return e.shortMessage || e.message;
  }
  if (e && typeof e === 'object' && (e as { code?: number }).code === 4001) return 'Rejected in the wallet.';
  return e instanceof Error ? e.message : String(e);
}
