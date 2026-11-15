/**
 * `@vgent/lifeline` — processes that die with the process that started them,
 * and the record a next instance sweeps by. See `tied.ts` and `registry.ts`.
 */
export { adoptKeptProcesses, endGuarded, guardProcess, spawnTied, type GuardOptions, type Tie, type TiedSpawnOptions } from "./tied.js";
export {
  endKeptProcesses,
  openProcessRegistry,
  processRegistryRoot,
  processTable,
  recordedProcesses,
  startedWithin,
  sweepProcesses,
  type ProcessEntry,
  type ProcessRow,
  type RecordedProcess,
  type SweepOptions,
  type SweepResult,
} from "./registry.js";
