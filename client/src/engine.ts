// The engine of the app. Its parts are in engine/ (review C.3.3).
import {EnginePlans} from './engine/plans.ts';

export {
  DIGESTED,
  NOT_DIGESTED,
  Refused,
  chainOrder,
  digest,
  digestNow,
  keptAfter,
  logDifference,
  placeAmounts,
  type Device,
  type EngineEvent,
  type EntryOut,
  type EntryRow,
  type FieldsOut,
  type LogCache,
  type Notification,
  type Passkey,
  type Plain,
  type ReconcileDraft,
  type Setup,
  type Status,
} from './engine/shared.ts';

/**
 * The engine of the app on this device.
 *
 * It holds accounts, the unlock step, devices, workspaces, membership and sync.
 */
export class Engine extends EnginePlans {}
